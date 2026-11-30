pub mod archive;
pub mod organization;
pub mod storage;
pub mod tag_merge;
pub mod thumbnails;

use axum::{
    Json,
    body::Body,
    extract::{
        Multipart, Path, Query, State,
        multipart::{Field, MultipartError},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqliteConnection, SqlitePool, Transaction, types::Json as SqlJson};
use std::{
    collections::HashSet,
    io::{self, ErrorKind},
    path::{Component, Path as FsPath, PathBuf},
    sync::Arc,
};
use tempfile::TempDir;
use tokio::{
    fs,
    io::AsyncWriteExt,
    sync::{Notify, RwLock, Semaphore},
};
use tokio_util::io::ReaderStream;

const PAGE_SIZE: i64 = 24;
const MAX_MODEL_SELECTION: usize = 8;
const MAX_FILES: usize = 32;
const MAX_FILE_BYTES: i64 = 128 * 1024 * 1024;
const MAX_FOLDER_BYTES: usize = 4096;
const MAX_FILENAME_BYTES: usize = 255;
// Match the attachment preview limit in frontend/src/previewLimits.ts.
const MAX_IMAGE_PREVIEW_BYTES: i64 = 24 * 1024 * 1024;
const IMAGE_PREVIEW_TYPES: &str = "(lower(f.name) GLOB '*.png' OR lower(f.name) GLOB '*.jpg'
    OR lower(f.name) GLOB '*.jpeg' OR lower(f.name) GLOB '*.webp' OR lower(f.name) GLOB '*.gif')";
const MAX_TITLE_CHARS: usize = 160;
const MAX_NOTES_CHARS: usize = 4000;
const MAX_TAGS: usize = 20;
const MAX_TAG_CHARS: usize = 48;

pub struct AppState {
    pub db: SqlitePool,
    pub files: PathBuf,
    pub upload_slots: Semaphore,
    pub archive_slots: Arc<Semaphore>,
    pub storage_cleanup: Arc<RwLock<()>>,
    pub thumbnail_work: Notify,
    pub ai: Option<organization::Ai>,
}

pub fn lock_storage(database: &FsPath) -> io::Result<std::fs::File> {
    // Recovery must only see records from previous runs of this database.
    let path = database.with_extension("lock");
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    lock.try_lock().map_err(|error| {
        let error = io::Error::from(error);
        io::Error::new(
            error.kind(),
            format!(
                "Could not lock library database at {}: {error}",
                path.display()
            ),
        )
    })?;
    Ok(lock)
}

enum FileFormat {
    Stl,
    ThreeMf,
    Step,
    SolidCraft,
    Png,
    Jpeg,
    Webp,
    Gif,
    Text,
}

impl FileFormat {
    fn from_name(name: &str) -> Option<Self> {
        match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "stl" => Some(Self::Stl),
            "3mf" => Some(Self::ThreeMf),
            "step" | "stp" => Some(Self::Step),
            "sc" => Some(Self::SolidCraft),
            "png" => Some(Self::Png),
            "jpg" | "jpeg" => Some(Self::Jpeg),
            "webp" => Some(Self::Webp),
            "gif" => Some(Self::Gif),
            "txt" | "md" => Some(Self::Text),
            _ => None,
        }
    }

    fn is_model_file(&self) -> bool {
        matches!(
            self,
            Self::Stl | Self::ThreeMf | Self::Step | Self::SolidCraft
        )
    }

    fn content_type(&self) -> &'static str {
        match self {
            Self::Stl => "model/stl",
            Self::ThreeMf => "model/3mf",
            Self::Step => "model/step",
            Self::SolidCraft => "application/octet-stream",
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
            Self::Text => "text/plain; charset=utf-8",
        }
    }

    fn matches_header(&self, prefix: &[u8], size: i64) -> bool {
        match self {
            Self::Stl => {
                // A binary STL can also start with "solid"; check its length first.
                let binary = prefix.get(80..84).is_some_and(|count| {
                    let triangles = u32::from_le_bytes(count.try_into().unwrap());
                    triangles > 0 && size == 84 + i64::from(triangles) * 50
                });
                binary
                    || prefix[..prefix.len().min(9)]
                        .windows(5)
                        .any(|word| word == b"solid")
            }
            Self::ThreeMf => prefix.starts_with(b"PK\x03\x04"),
            Self::Step => prefix
                .strip_prefix(b"\xef\xbb\xbf")
                .unwrap_or(prefix)
                .trim_ascii_start()
                .starts_with(b"ISO-10303-21;"),
            // SolidCraft saves either a ZIP container or a plain JSON design.
            Self::SolidCraft => {
                prefix.starts_with(b"PK\x03\x04")
                    || prefix
                        .strip_prefix(b"\xef\xbb\xbf")
                        .unwrap_or(prefix)
                        .trim_ascii_start()
                        .starts_with(b"{")
            }
            Self::Png => prefix.starts_with(b"\x89PNG\r\n\x1a\n"),
            Self::Jpeg => prefix.starts_with(b"\xff\xd8\xff"),
            Self::Webp => prefix.starts_with(b"RIFF") && prefix.get(8..12) == Some(b"WEBP"),
            Self::Gif => prefix.starts_with(b"GIF87a") || prefix.starts_with(b"GIF89a"),
            Self::Text => size > 0,
        }
    }
}

type SharedState = State<Arc<AppState>>;
type Result<T> = std::result::Result<T, ApiError>;

const MODEL_NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "Model not found.");
const FILE_NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "File not found.");
const FILE_STORAGE_PATH: &str = "COALESCE(storage_path, CAST(position AS TEXT))";

pub struct ApiError(StatusCode, &'static str);

impl ApiError {
    fn bad_request(message: &'static str) -> Self {
        Self(StatusCode::BAD_REQUEST, message)
    }

    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Library error: {error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Library operation failed.",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, self.1).into_response()
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}

impl From<std::io::Error> for ApiError {
    fn from(error: std::io::Error) -> Self {
        Self::internal(error)
    }
}

impl From<MultipartError> for ApiError {
    fn from(error: MultipartError) -> Self {
        Self(
            error.status(),
            "Upload was interrupted, invalid, or too large.",
        )
    }
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ModelSummary {
    id: String,
    title: String,
    favorite: bool,
    file_count: i64,
    #[sqlx(json)]
    preview_file: Option<ModelFile>,
    preview_image_id: Option<i64>,
    thumbnail_id: Option<i64>,
    thumbnail_status: String,
    #[sqlx(json)]
    category: Option<Category>,
    #[sqlx(json)]
    tags: Vec<String>,
}

#[derive(Deserialize, Serialize, sqlx::FromRow)]
struct ModelFile {
    id: i64,
    name: String,
    size: i64,
    folder: Option<String>,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ModelMetadata {
    id: String,
    title: String,
    notes: String,
    revision: i64,
    #[sqlx(json)]
    category: Option<Category>,
    #[sqlx(json)]
    tags: Vec<String>,
}

const SELECT_METADATA: &str = "SELECT m.id, m.title, m.notes, m.revision, m.favorite, cover.file_id AS cover_file_id,
     CASE WHEN c.id IS NULL THEN 'null' ELSE json_object('id', c.id, 'name', c.name) END AS category,
     (SELECT json_group_array(tag ORDER BY tag) FROM model_tags WHERE model_id = m.id) AS tags
     FROM models m LEFT JOIN categories c ON c.id = m.category_id
     LEFT JOIN model_covers cover ON cover.model_id = m.id WHERE m.id = ?";

#[derive(Serialize, sqlx::FromRow)]
pub struct ModelDetail {
    #[serde(flatten)]
    #[sqlx(flatten)]
    metadata: ModelMetadata,
    favorite: bool,
    cover_file_id: Option<i64>,
    #[sqlx(skip)]
    files: Vec<ModelFile>,
}

#[derive(Serialize)]
struct ModelFiles {
    files: Vec<ModelFile>,
}

#[derive(Deserialize)]
pub struct MetadataUpdate {
    title: String,
    notes: String,
    revision: i64,
    tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_category_change")]
    category_id: Option<Option<i64>>,
}

// An omitted field keeps the current category; an explicit null clears it.
fn deserialize_category_change<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::deserialize(deserializer).map(Some)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ModelSort {
    #[default]
    Newest,
    Oldest,
    NameAsc,
    NameDesc,
}

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    tag: String,
    #[serde(default)]
    tags: String,
    #[serde(default)]
    page: u32,
    category: Option<i64>,
    #[serde(default)]
    sort: ModelSort,
    #[serde(default)]
    favorites: bool,
}

#[derive(Serialize)]
pub struct ModelPage {
    models: Vec<ModelSummary>,
    has_more: bool,
}

#[derive(Deserialize)]
pub struct CatalogQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    page: u32,
}

#[derive(Serialize, sqlx::FromRow)]
struct TagSummary {
    id: i64,
    tag: String,
    model_count: i64,
}

#[derive(Serialize)]
pub struct TagPage {
    tags: Vec<TagSummary>,
    has_more: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum TagSort {
    #[default]
    Name,
    Popular,
    LeastPopular,
}

#[derive(Deserialize)]
pub struct TagQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    page: u32,
    #[serde(default)]
    sort: TagSort,
    #[serde(default)]
    hide_rare: bool,
}

pub async fn list_tags(
    State(state): SharedState,
    Query(query): Query<TagQuery>,
) -> Result<Json<TagPage>> {
    let search = query.q.trim().to_lowercase();
    if search.chars().count() > MAX_TAG_CHARS {
        return Err(ApiError::bad_request(
            "Tag search is limited to 48 characters.",
        ));
    }
    let order = match query.sort {
        TagSort::Name => "(t.name = ?1) DESC, t.name",
        TagSort::Popular => "model_count DESC, t.name",
        TagSort::LeastPopular => "model_count ASC, t.name",
    };
    let mut tags = sqlx::query_as(&format!(
        "SELECT t.id, t.name AS tag,
             (SELECT COUNT(*) FROM model_tags WHERE tag = t.name) AS model_count
         FROM tags t
         WHERE (?1 = '' OR instr(t.name, ?1) > 0)
           AND (NOT ?2 OR EXISTS (
               SELECT 1 FROM model_tags WHERE tag = t.name LIMIT 1 OFFSET 1
           ))
         ORDER BY {order} LIMIT ?3 OFFSET ?4",
    ))
    .bind(search)
    .bind(query.hide_rare)
    .bind(PAGE_SIZE + 1)
    .bind(i64::from(query.page) * PAGE_SIZE)
    .fetch_all(&state.db)
    .await?;
    let has_more = tags.len() > PAGE_SIZE as usize;
    tags.truncate(PAGE_SIZE as usize);
    Ok(Json(TagPage { tags, has_more }))
}

#[derive(Deserialize, Serialize)]
pub struct TagName {
    tag: String,
}

fn tag_write_error(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(|error| error.is_unique_violation())
    {
        ApiError(StatusCode::CONFLICT, "A tag with that name already exists.")
    } else {
        error.into()
    }
}

pub async fn create_tag(
    State(state): SharedState,
    headers: HeaderMap,
    Json(input): Json<TagName>,
) -> Result<(StatusCode, Json<TagName>)> {
    require_same_origin(&headers)?;
    let tag = normalize_tag(&input.tag)?;
    sqlx::query("INSERT INTO tags (name) VALUES (?)")
        .bind(&tag)
        .execute(&state.db)
        .await
        .map_err(tag_write_error)?;
    Ok((StatusCode::CREATED, Json(TagName { tag })))
}

pub async fn rename_tag(
    State(state): SharedState,
    Path(id): Path<i64>,
    headers: HeaderMap,
    Json(input): Json<TagName>,
) -> Result<Json<TagName>> {
    require_same_origin(&headers)?;
    let tag = normalize_tag(&input.tag)?;
    let updated = sqlx::query("UPDATE tags SET name = ? WHERE id = ?")
        .bind(&tag)
        .bind(id)
        .execute(&state.db)
        .await
        .map_err(tag_write_error)?;
    if updated.rows_affected() == 0 {
        return Err(ApiError(StatusCode::NOT_FOUND, "Tag not found."));
    }
    Ok(Json(TagName { tag }))
}

pub async fn delete_tag(
    State(state): SharedState,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> Result<Json<TagName>> {
    require_same_origin(&headers)?;
    let tag = sqlx::query_scalar("DELETE FROM tags WHERE id = ? RETURNING name")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "Tag not found."))?;
    Ok(Json(TagName { tag }))
}

fn normalize_tag(tag: &str) -> Result<String> {
    let tag = tag.trim().to_lowercase();
    if tag.is_empty()
        || tag.chars().count() > MAX_TAG_CHARS
        || tag.chars().any(|ch| ch == ',' || ch.is_control())
    {
        return Err(ApiError::bad_request(
            "Tags must be 1–48 characters, without commas or control characters.",
        ));
    }
    Ok(tag)
}

fn normalize_tags(tags: Vec<String>) -> Result<Vec<String>> {
    let mut tags: Vec<_> = tags
        .iter()
        .map(|tag| normalize_tag(tag))
        .collect::<Result<_>>()?;
    tags.sort_unstable();
    tags.dedup();
    if tags.len() > MAX_TAGS {
        return Err(ApiError::bad_request("Use at most 20 tags per model."));
    }
    Ok(tags)
}

const MAX_CATEGORY_CHARS: usize = 80;

#[derive(Deserialize, Serialize, sqlx::FromRow)]
pub struct Category {
    id: i64,
    name: String,
}

#[derive(Serialize, sqlx::FromRow)]
struct CategorySummary {
    #[serde(flatten)]
    #[sqlx(flatten)]
    category: Category,
    model_count: i64,
}

#[derive(Serialize)]
pub struct CategoryPage {
    categories: Vec<CategorySummary>,
    has_more: bool,
}

pub async fn list_categories(
    State(state): SharedState,
    Query(query): Query<CatalogQuery>,
) -> Result<Json<CategoryPage>> {
    let search = query.q.trim();
    if search.chars().count() > MAX_CATEGORY_CHARS {
        return Err(ApiError::bad_request(
            "Category search is limited to 80 characters.",
        ));
    }
    let mut categories = sqlx::query_as(
        "SELECT c.id, c.name,
             (SELECT COUNT(*) FROM models WHERE category_id = c.id) AS model_count
         FROM categories c WHERE ?1 = '' OR instr(c.name_key, ?1) > 0
         ORDER BY (c.name_key = ?1) DESC, c.name_key LIMIT ?2 OFFSET ?3",
    )
    .bind(search.to_lowercase())
    .bind(PAGE_SIZE + 1)
    .bind(i64::from(query.page) * PAGE_SIZE)
    .fetch_all(&state.db)
    .await?;
    let has_more = categories.len() > PAGE_SIZE as usize;
    categories.truncate(PAGE_SIZE as usize);
    Ok(Json(CategoryPage {
        categories,
        has_more,
    }))
}

const CATEGORY_NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "Category not found.");

pub async fn get_category(
    State(state): SharedState,
    Path(id): Path<i64>,
) -> Result<Json<Category>> {
    let category = sqlx::query_as("SELECT id, name FROM categories WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(CATEGORY_NOT_FOUND)?;
    Ok(Json(category))
}

#[derive(Deserialize)]
pub struct CategoryName {
    name: String,
}

fn category_name(input: &CategoryName) -> Result<&str> {
    let name = input.name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_CATEGORY_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request(
            "Category names must be 1–80 characters, without control characters.",
        ));
    }
    Ok(name)
}

fn category_write_error(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(|error| error.is_unique_violation())
    {
        ApiError(
            StatusCode::CONFLICT,
            "A category with that name already exists.",
        )
    } else {
        error.into()
    }
}

pub async fn create_category(
    State(state): SharedState,
    headers: HeaderMap,
    Json(input): Json<CategoryName>,
) -> Result<(StatusCode, Json<Category>)> {
    require_same_origin(&headers)?;
    let name = category_name(&input)?;
    let category =
        sqlx::query_as("INSERT INTO categories (name, name_key) VALUES (?, ?) RETURNING id, name")
            .bind(name)
            .bind(name.to_lowercase())
            .fetch_one(&state.db)
            .await
            .map_err(category_write_error)?;
    Ok((StatusCode::CREATED, Json(category)))
}

pub async fn rename_category(
    State(state): SharedState,
    Path(id): Path<i64>,
    headers: HeaderMap,
    Json(input): Json<CategoryName>,
) -> Result<Json<Category>> {
    require_same_origin(&headers)?;
    let name = category_name(&input)?;
    let category = sqlx::query_as(
        "UPDATE categories SET name = ?, name_key = ? WHERE id = ? RETURNING id, name",
    )
    .bind(name)
    .bind(name.to_lowercase())
    .bind(id)
    .fetch_optional(&state.db)
    .await
    .map_err(category_write_error)?
    .ok_or(CATEGORY_NOT_FOUND)?;
    Ok(Json(category))
}

pub async fn delete_category(
    State(state): SharedState,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> Result<Json<Category>> {
    require_same_origin(&headers)?;
    let category = sqlx::query_as("DELETE FROM categories WHERE id = ? RETURNING id, name")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(CATEGORY_NOT_FOUND)?;
    Ok(Json(category))
}

pub async fn list(
    State(state): SharedState,
    Query(query): Query<ListQuery>,
) -> Result<Json<ModelPage>> {
    let search = query.q.trim();
    if search.chars().count() > 160 {
        return Err(ApiError::bad_request(
            "Search is limited to 160 characters.",
        ));
    }
    let mut tags: Vec<_> = query
        .tags
        .split(',')
        .chain(std::iter::once(query.tag.as_str()))
        .filter(|tag| !tag.trim().is_empty())
        .map(normalize_tag)
        .collect::<Result<_>>()?;
    tags.sort_unstable();
    tags.dedup();
    if tags.len() > MAX_TAGS {
        return Err(ApiError::bad_request("Filter by at most 20 tags."));
    }
    let order = match query.sort {
        ModelSort::Newest => "m.created_at DESC, m.id DESC",
        ModelSort::Oldest => "m.created_at ASC, m.id ASC",
        ModelSort::NameAsc => "m.title COLLATE NATURAL_NAME ASC, m.id ASC",
        ModelSort::NameDesc => "m.title COLLATE NATURAL_NAME DESC, m.id DESC",
    };
    let statement = format!(
        "SELECT m.id, m.title, m.favorite, (SELECT COUNT(*) FROM files WHERE model_id = m.id) AS file_count,
             COALESCE((
                 SELECT json_object('id', f.id, 'name', f.name, 'size', f.size, 'folder', f.folder)
                 FROM files f WHERE f.model_id = m.id AND (
                     lower(f.name) GLOB '*.stl' OR lower(f.name) GLOB '*.3mf'
                     OR lower(f.name) GLOB '*.step' OR lower(f.name) GLOB '*.stp'
                 ) ORDER BY f.position LIMIT 1
             ), 'null') AS preview_file,
             COALESCE((
                 SELECT f.id FROM files f WHERE f.id = cover.file_id AND f.model_id = m.id
                   AND f.size <= {MAX_IMAGE_PREVIEW_BYTES} AND {IMAGE_PREVIEW_TYPES}
             ), (
                 SELECT f.id FROM files f WHERE f.model_id = m.id
                   AND f.size <= {MAX_IMAGE_PREVIEW_BYTES} AND {IMAGE_PREVIEW_TYPES}
                 ORDER BY f.position LIMIT 1
              )) AS preview_image_id,
              thumb.id AS thumbnail_id,
              CASE WHEN thumb.finished = 0 THEN 'pending' WHEN thumb.png IS NOT NULL THEN 'ready'
                   ELSE 'unavailable' END AS thumbnail_status,
             CASE WHEN c.id IS NULL THEN 'null' ELSE json_object('id', c.id, 'name', c.name) END AS category,
             (SELECT json_group_array(tag ORDER BY tag) FROM model_tags WHERE model_id = m.id) AS tags
         FROM models m LEFT JOIN categories c ON c.id = m.category_id
          LEFT JOIN model_covers cover ON cover.model_id = m.id
          LEFT JOIN thumbnails thumb ON thumb.model_id = m.id
         WHERE (?1 = '' OR instr(lower(m.title), lower(?1)) > 0
             OR instr(lower(m.notes), lower(?1)) > 0 OR instr(c.name_key, ?2) > 0 OR EXISTS (
                  SELECT 1 FROM files f WHERE f.model_id = m.id
                    AND instr(lower(COALESCE(f.folder || '/', '') || f.name), lower(?1)) > 0
             ) OR EXISTS (
                 SELECT 1 FROM model_tags t WHERE t.model_id = m.id AND instr(t.tag, ?2) > 0
             )
           ) AND NOT EXISTS (
               SELECT 1 FROM json_each(?3) selected WHERE NOT EXISTS (
                   SELECT 1 FROM model_tags t WHERE t.model_id = m.id AND t.tag = selected.value
               )
           ) AND (?4 IS NULL OR m.category_id = ?4 OR (?4 = 0 AND m.category_id IS NULL))
           AND (NOT ?5 OR m.favorite = 1)
         ORDER BY {order} LIMIT ?6 OFFSET ?7"
    );
    let mut models = sqlx::query_as(&statement)
        .bind(search)
        .bind(search.to_lowercase())
        .bind(sqlx::types::Json(tags))
        .bind(query.category)
        .bind(query.favorites)
        .bind(PAGE_SIZE + 1)
        .bind(i64::from(query.page) * PAGE_SIZE)
        .fetch_all(&state.db)
        .await?;
    let has_more = models.len() > PAGE_SIZE as usize;
    models.truncate(PAGE_SIZE as usize);
    Ok(Json(ModelPage { models, has_more }))
}

pub async fn detail(
    State(state): SharedState,
    Path(id): Path<String>,
) -> Result<Json<ModelDetail>> {
    let mut transaction = state.db.begin().await?;
    let mut detail: ModelDetail = sqlx::query_as(SELECT_METADATA)
        .bind(&id)
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(MODEL_NOT_FOUND)?;
    detail.files = model_files(&id, &mut transaction).await?;
    transaction.commit().await?;
    Ok(Json(detail))
}

#[derive(Deserialize)]
pub struct FavoriteUpdate {
    favorite: bool,
}

pub async fn set_favorite(
    State(state): SharedState,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(update): Json<FavoriteUpdate>,
) -> Result<StatusCode> {
    require_same_origin(&headers)?;
    let updated = sqlx::query("UPDATE models SET favorite = ? WHERE id = ?")
        .bind(update.favorite)
        .bind(id)
        .execute(&state.db)
        .await?;
    if updated.rows_affected() == 0 {
        return Err(MODEL_NOT_FOUND);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct CategoryAssignment {
    model_ids: Vec<String>,
    category_id: i64,
}

#[derive(Serialize)]
pub struct BulkModelEditResult {
    changed: u64,
}

fn validate_model_selection(ids: &[String]) -> Result<()> {
    if ids.is_empty() || ids.len() > MAX_MODEL_SELECTION {
        return Err(ApiError::bad_request("Choose 1–8 models."));
    }
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(ApiError::bad_request("Choose distinct models."));
    }
    Ok(())
}

async fn require_selected_models(ids: &[String], db: &mut SqliteConnection) -> Result<()> {
    let found: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM models WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(SqlJson(ids))
    .fetch_one(db)
    .await?;
    if found != ids.len() as i64 {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "A selected model no longer exists. Reload the library and select models again.",
        ));
    }
    Ok(())
}

pub async fn assign_category(
    State(state): SharedState,
    headers: HeaderMap,
    Json(assignment): Json<CategoryAssignment>,
) -> Result<Json<BulkModelEditResult>> {
    require_same_origin(&headers)?;
    let ids = &assignment.model_ids;
    validate_model_selection(ids)?;

    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let category_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?)")
            .bind(assignment.category_id)
            .fetch_one(&mut *transaction)
            .await?;
    if !category_exists {
        return Err(ApiError::bad_request(
            "The selected category no longer exists. Choose an existing category.",
        ));
    }
    require_selected_models(ids, &mut transaction).await?;

    let changed = sqlx::query(
        "UPDATE models SET category_id = ?1, revision = revision + 1
         WHERE category_id IS NOT ?1 AND id IN (SELECT value FROM json_each(?2))",
    )
    .bind(assignment.category_id)
    .bind(SqlJson(ids))
    .execute(&mut *transaction)
    .await?
    .rows_affected();
    transaction.commit().await?;
    Ok(Json(BulkModelEditResult { changed }))
}

#[derive(Deserialize, Serialize)]
struct TagReference {
    id: i64,
    tag: String,
}

async fn require_existing_tags(tags: &[&TagReference], db: &mut SqliteConnection) -> Result<()> {
    // Match the ID and name so renames and reuse of a deleted name invalidate the selection.
    let matched: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM json_each(?) AS wanted
         JOIN tags t ON t.id = wanted.value ->> 'id' AND t.name = wanted.value ->> 'tag'",
    )
    .bind(SqlJson(tags))
    .fetch_one(db)
    .await?;
    if matched != tags.len() as i64 {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "A selected tag was renamed or deleted. Choose the tags again.",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct BulkTagAddition {
    model_ids: Vec<String>,
    tags: Vec<TagReference>,
}

pub async fn add_tags(
    State(state): SharedState,
    headers: HeaderMap,
    Json(addition): Json<BulkTagAddition>,
) -> Result<Json<BulkModelEditResult>> {
    require_same_origin(&headers)?;
    let ids = &addition.model_ids;
    validate_model_selection(ids)?;
    if addition.tags.is_empty() || addition.tags.len() > MAX_TAGS {
        return Err(ApiError::bad_request("Choose 1–20 tags."));
    }

    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    require_selected_models(ids, &mut transaction).await?;
    let tags: Vec<_> = addition.tags.iter().collect();
    require_existing_tags(&tags, &mut transaction).await?;

    let names: Vec<_> = tags.iter().map(|entry| &entry.tag).collect();
    let exceeds_limit: bool = sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM json_each(?1) AS model
             WHERE (
                 SELECT COUNT(*) FROM (
                     SELECT tag FROM model_tags WHERE model_id = model.value
                     UNION SELECT value FROM json_each(?2)
                 )
             ) > ?3
         )",
    )
    .bind(SqlJson(ids))
    .bind(SqlJson(&names))
    .bind(MAX_TAGS as i64)
    .fetch_one(&mut *transaction)
    .await?;
    if exceeds_limit {
        return Err(ApiError::bad_request(
            "Adding these tags would exceed 20 tags on at least one selected model. No tags were added.",
        ));
    }

    let changed_ids: Vec<String> = sqlx::query_scalar(
        "INSERT INTO model_tags (model_id, tag)
         SELECT model.value, tag.value FROM json_each(?) AS model, json_each(?) AS tag
         WHERE true
         ON CONFLICT (model_id, tag) DO NOTHING
         RETURNING model_id",
    )
    .bind(SqlJson(ids))
    .bind(SqlJson(&names))
    .fetch_all(&mut *transaction)
    .await?;
    let changed = sqlx::query(
        "UPDATE models SET revision = revision + 1
         WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(SqlJson(&changed_ids))
    .execute(&mut *transaction)
    .await?
    .rows_affected();
    transaction.commit().await?;
    Ok(Json(BulkModelEditResult { changed }))
}

#[derive(Deserialize)]
pub struct CoverUpdate {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    file_id: Option<i64>,
}

pub async fn set_cover(
    State(state): SharedState,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(update): Json<CoverUpdate>,
) -> Result<StatusCode> {
    require_same_origin(&headers)?;
    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM models WHERE id = ?)")
        .bind(&id)
        .fetch_one(&mut *transaction)
        .await?;
    if !exists {
        return Err(MODEL_NOT_FOUND);
    }

    if let Some(file_id) = update.file_id {
        let updated = sqlx::query(&format!(
            "INSERT INTO model_covers (model_id, file_id)
             SELECT f.model_id, f.id FROM files f
             WHERE f.model_id = ? AND f.id = ? AND f.size <= {MAX_IMAGE_PREVIEW_BYTES} AND {IMAGE_PREVIEW_TYPES}
             ON CONFLICT (model_id) DO UPDATE SET file_id = excluded.file_id"
        ))
        .bind(&id)
        .bind(file_id)
        .execute(&mut *transaction)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(ApiError::bad_request(
                "Choose a picture attached to this model within the preview limit.",
            ));
        }
    } else {
        sqlx::query("DELETE FROM model_covers WHERE model_id = ?")
            .bind(&id)
            .execute(&mut *transaction)
            .await?;
    }

    transaction.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_model(
    State(state): SharedState,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode> {
    require_same_origin(&headers)?;
    let mut transaction = state.db.begin().await?;
    let id: String = sqlx::query_scalar("DELETE FROM models WHERE id = ? RETURNING id")
        .bind(id)
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(MODEL_NOT_FOUND)?;
    // Record the directory in the same transaction that removes its catalog
    // entry. A crash can leave cleanup pending, but can't leave a visible model
    // pointing at files this deletion removed.
    queue_storage_deletion(&mut *transaction, &id, true).await?;
    transaction.commit().await?;
    finish_storage_deletion(state, id, true).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_file(
    State(state): SharedState,
    Path((id, file_id)): Path<(String, i64)>,
    headers: HeaderMap,
) -> Result<StatusCode> {
    require_same_origin(&headers)?;
    // Serialize the last-part check with every append and deletion.
    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let files = model_files(&id, &mut transaction).await?;
    let target = files
        .iter()
        .find(|file| file.id == file_id)
        .ok_or(FILE_NOT_FOUND)?;
    if is_model_file(&target.name)
        && !files
            .iter()
            .any(|file| file.id != file_id && is_model_file(&file.name))
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Keep at least one 3D file, or delete the entire model.",
        ));
    }

    let path: String = sqlx::query_scalar(&format!(
        "DELETE FROM files WHERE id = ? RETURNING model_id || '/' || {FILE_STORAGE_PATH}"
    ))
    .bind(file_id)
    .fetch_one(&mut *transaction)
    .await?;
    queue_storage_deletion(&mut *transaction, &path, false).await?;
    tokio::spawn(async move {
        thumbnails::enqueue(&mut transaction, &id).await?;
        transaction.commit().await?;
        state.thumbnail_work.notify_one();
        clean_deleted_storage(&state, &path, false).await;
        Ok::<_, sqlx::Error>(())
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(StatusCode::NO_CONTENT)
}

fn is_model_file(name: &str) -> bool {
    FileFormat::from_name(name).is_some_and(|format| format.is_model_file())
}

async fn queue_storage_deletion<'e>(
    executor: impl sqlx::Executor<'e, Database = Sqlite>,
    path: &str,
    is_directory: bool,
) -> Result<()> {
    sqlx::query("INSERT INTO pending_storage_deletions (path, is_directory) VALUES (?, ?)")
        .bind(path)
        .bind(is_directory)
        .execute(executor)
        .await?;
    Ok(())
}

async fn clear_storage_deletion<'e>(
    executor: impl sqlx::Executor<'e, Database = Sqlite>,
    path: &str,
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM pending_storage_deletions WHERE path = ?")
        .bind(path)
        .execute(executor)
        .await?;
    Ok(())
}

async fn finish_storage_deletion(
    state: Arc<AppState>,
    path: String,
    is_directory: bool,
) -> Result<()> {
    // A download can defer cleanup past the lifetime of the DELETE request.
    tokio::spawn(async move { clean_deleted_storage(&state, &path, is_directory).await })
        .await
        .map_err(ApiError::internal)
}

pub async fn resume_storage_deletions(state: &AppState) -> std::result::Result<(), sqlx::Error> {
    // Wait out any final SQLite write from a previous instance before reading
    // recovery records. An upload's inserts and removal of its record commit together.
    state
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await?
        .commit()
        .await?;
    let mut after = String::new();
    loop {
        let entries: Vec<(String, bool)> = sqlx::query_as(
            "SELECT path, is_directory FROM pending_storage_deletions WHERE path > ?
             ORDER BY path LIMIT ?",
        )
        .bind(&after)
        .bind(PAGE_SIZE)
        .fetch_all(&state.db)
        .await?;
        if entries.is_empty() {
            return Ok(());
        }
        for (path, is_directory) in entries {
            clean_deleted_storage(state, &path, is_directory).await;
            after = path;
        }
    }
}

async fn clean_deleted_storage(state: &AppState, relative: &str, is_directory: bool) {
    let guard = state.storage_cleanup.write().await;
    let result = remove_deleted_storage(&state.files, FsPath::new(relative), is_directory).await;
    drop(guard);
    if let Err(error) = result
        && error.kind() != ErrorKind::NotFound
    {
        eprintln!("Could not remove deleted storage {relative}: {error}");
        return;
    }
    if let Err(error) = clear_storage_deletion(&state.db, relative).await {
        eprintln!("Could not clear pending storage deletion for {relative}: {error}");
    }
}

async fn remove_deleted_storage(
    root: &FsPath,
    relative: &FsPath,
    is_directory: bool,
) -> io::Result<()> {
    let mut path = root.to_owned();
    let mut components = relative.components().peekable();
    while let Some(Component::Normal(component)) = components.next() {
        path.push(component);
        if components.peek().is_none() {
            return if is_directory {
                fs::remove_dir_all(path).await
            } else {
                remove_original(&path, relative).await
            };
        }
        // A model or batch directory replaced with a symlink must not direct
        // cleanup outside the library.
        if !fs::symlink_metadata(&path).await?.is_dir() {
            return Err(io::Error::other("Storage parent is not a directory"));
        }
    }
    Err(io::Error::other("Invalid relative storage path"))
}

async fn remove_original(path: &FsPath, relative: &FsPath) -> std::io::Result<()> {
    match fs::remove_file(path).await {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    // Appended originals live one level deeper. Remove the batch directory only
    // if it is empty; the top-level model directory belongs to the model.
    if relative.components().count() == 3
        && let Some(batch) = path.parent()
    {
        match fs::remove_dir(batch).await {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::DirectoryNotEmpty => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

async fn model_files(id: &str, connection: &mut SqliteConnection) -> Result<Vec<ModelFile>> {
    Ok(sqlx::query_as(
        "SELECT id, name, size, folder FROM files WHERE model_id = ? ORDER BY position",
    )
    .bind(id)
    .fetch_all(connection)
    .await?)
}

pub async fn update_metadata(
    State(state): SharedState,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(update): Json<MetadataUpdate>,
) -> Result<Json<ModelMetadata>> {
    require_same_origin(&headers)?;
    let title = update.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE_CHARS {
        return Err(ApiError::bad_request(
            "Enter a model name of 1–160 characters.",
        ));
    }
    let notes = update.notes.trim();
    if notes.chars().count() > MAX_NOTES_CHARS {
        return Err(ApiError::bad_request(
            "Notes are limited to 4,000 characters.",
        ));
    }
    let tags = update.tags.map(normalize_tags).transpose()?;
    let mut transaction = state.db.begin().await?;
    let updated = sqlx::query(
        "UPDATE models SET title = ?, notes = ?, revision = revision + 1
         WHERE id = ? AND revision = ?",
    )
    .bind(title)
    .bind(notes)
    .bind(&id)
    .bind(update.revision)
    .execute(&mut *transaction)
    .await?;
    if updated.rows_affected() == 0 {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM models WHERE id = ?)")
            .bind(&id)
            .fetch_one(&mut *transaction)
            .await?;
        return Err(if exists {
            ApiError(
                StatusCode::CONFLICT,
                "This model was edited elsewhere. Reload before saving again.",
            )
        } else {
            MODEL_NOT_FOUND
        });
    }

    if let Some(category_id) = update.category_id {
        let assigned = sqlx::query(
            "UPDATE models SET category_id = ?1 WHERE id = ?2 AND
             (?1 IS NULL OR EXISTS(SELECT 1 FROM categories WHERE id = ?1))",
        )
        .bind(category_id)
        .bind(&id)
        .execute(&mut *transaction)
        .await?;
        if assigned.rows_affected() == 0 {
            return Err(ApiError::bad_request(
                "The selected category no longer exists. Choose an existing category.",
            ));
        }
    }

    if let Some(tags) = tags {
        sqlx::query("DELETE FROM model_tags WHERE model_id = ?")
            .bind(&id)
            .execute(&mut *transaction)
            .await?;
        for tag in tags {
            let assigned = sqlx::query(
                "INSERT INTO model_tags (model_id, tag) SELECT ?, name FROM tags WHERE name = ?",
            )
            .bind(&id)
            .bind(tag)
            .execute(&mut *transaction)
            .await?;
            if assigned.rows_affected() == 0 {
                return Err(ApiError::bad_request(
                    "A selected tag does not exist. Choose a tag from the shared catalog.",
                ));
            }
        }
    }
    let metadata = sqlx::query_as(SELECT_METADATA)
        .bind(&id)
        .fetch_one(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(Json(metadata))
}

fn require_same_origin(headers: &HeaderMap) -> Result<()> {
    let foreign_site = headers
        .get("sec-fetch-site")
        .is_some_and(|site| site != "same-origin" && site != "none");
    let foreign_origin = headers.get(header::ORIGIN).is_some_and(|origin| {
        let authority = origin
            .to_str()
            .ok()
            .and_then(|value| value.strip_prefix("http://"));
        authority.is_none()
            || authority
                != headers
                    .get(header::HOST)
                    .and_then(|host| host.to_str().ok())
    });
    if foreign_site || foreign_origin {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Make changes from the Makerbucket page.",
        ));
    }
    Ok(())
}

pub async fn upload(
    State(state): SharedState,
    headers: HeaderMap,
    form: Multipart,
) -> Result<impl IntoResponse> {
    require_same_origin(&headers)?;
    let _permit = upload_slot(&state)?;
    let directory = UploadDirectory::create(state.clone(), None).await?;
    let id = directory.name().to_owned();
    let (mut title, received) = receive_upload(form, directory.path(), true).await?;
    let first = received
        .iter()
        .find(|file| file.format.is_model_file())
        .ok_or(ApiError::bad_request(
            "Include at least one STL, 3MF, STEP, STP, or SolidCraft (.sc) file.",
        ))?;
    if title.is_empty() {
        title = first
            .name
            .rsplit_once('.')
            .map_or(first.name.as_str(), |(stem, _)| stem)
            .trim()
            .chars()
            .take(MAX_TITLE_CHARS)
            .collect();
        if title.is_empty() {
            title = "Untitled model".into();
        }
    }

    let mut transaction = state.db.begin().await?;
    sqlx::query("INSERT INTO models (id, title) VALUES (?, ?)")
        .bind(&id)
        .bind(&title)
        .execute(&mut *transaction)
        .await?;
    insert_files(&mut transaction, &id, 0, None, received).await?;
    thumbnails::enqueue(&mut transaction, &id).await?;
    let files = model_files(&id, &mut transaction).await?;
    directory.commit(transaction).await?;
    Ok((
        StatusCode::CREATED,
        Json(ModelDetail {
            metadata: ModelMetadata {
                id,
                title,
                notes: String::new(),
                revision: 0,
                category: None,
                tags: Vec::new(),
            },
            favorite: false,
            cover_file_id: None,
            files,
        }),
    ))
}

pub async fn append_files(
    State(state): SharedState,
    Path(id): Path<String>,
    headers: HeaderMap,
    form: Multipart,
) -> Result<impl IntoResponse> {
    require_same_origin(&headers)?;
    let _permit = upload_slot(&state)?;
    let id: String = sqlx::query_scalar("SELECT id FROM models WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(MODEL_NOT_FOUND)?;
    // Keep each batch in its own directory so publishing only changes SQLite and
    // duplicate filenames never overwrite existing originals.
    let directory = UploadDirectory::create(state.clone(), Some(&id)).await?;
    let (_, received) = receive_upload(form, directory.path(), false).await?;
    if received.is_empty() {
        return Err(ApiError::bad_request("Choose at least one file to add."));
    }

    // Take the write lock before reading the count and next position so concurrent
    // appends cannot reserve the same positions or exceed the per-model limit.
    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let (count, position): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(f.id), COALESCE(MAX(f.position) + 1, 0)
         FROM models m LEFT JOIN files f ON f.model_id = m.id WHERE m.id = ? GROUP BY m.id",
    )
    .bind(&id)
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(MODEL_NOT_FOUND)?;
    if count as usize + received.len() > MAX_FILES {
        return Err(ApiError::bad_request("Upload at most 32 files per model."));
    }
    insert_files(
        &mut transaction,
        &id,
        position,
        Some(directory.name()),
        received,
    )
    .await?;
    thumbnails::enqueue(&mut transaction, &id).await?;
    let files = model_files(&id, &mut transaction).await?;
    directory.commit(transaction).await?;
    Ok((StatusCode::CREATED, Json(ModelFiles { files })))
}

fn upload_slot(state: &AppState) -> Result<tokio::sync::SemaphorePermit<'_>> {
    state.upload_slots.try_acquire().map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Uploads are busy. Please try again.",
        )
    })
}

struct UploadedFile {
    name: String,
    size: i64,
    format: FileFormat,
    folder: Option<String>,
}

async fn receive_upload(
    mut form: Multipart,
    directory: &FsPath,
    allow_title: bool,
) -> Result<(String, Vec<UploadedFile>)> {
    let mut received = Vec::new();
    let mut title = String::new();
    let mut relative_path = None;

    while let Some(field) = form.next_field().await? {
        match field.name() {
            Some("title") if allow_title && relative_path.is_none() => {
                let text = upload_text(
                    field,
                    MAX_TITLE_CHARS * 4,
                    "Title is limited to 160 characters.",
                )
                .await?;
                let value = text.trim();
                if value.chars().count() > MAX_TITLE_CHARS {
                    return Err(ApiError::bad_request("Title is limited to 160 characters."));
                }
                title = value.to_owned();
            }
            // A relative path applies only to the next file. Keeping it in a text
            // field preserves characters that browsers escape in multipart filenames.
            Some("relative_path") if allow_title && relative_path.is_none() => {
                relative_path = Some(
                    upload_text(
                        field,
                        MAX_FOLDER_BYTES + 1 + MAX_FILENAME_BYTES,
                        "Relative file path is too long.",
                    )
                    .await?,
                );
            }
            Some("files") => {
                if received.len() == MAX_FILES {
                    return Err(ApiError::bad_request("Upload at most 32 files per model."));
                }
                let path = directory.join(received.len().to_string());
                received.push(write_upload_file(field, path, relative_path.take()).await?);
            }
            _ => return Err(ApiError::bad_request("Unexpected upload field.")),
        }
    }
    if relative_path.is_some() {
        return Err(ApiError::bad_request(
            "A relative path must be followed by a file.",
        ));
    }
    Ok((title, received))
}

async fn upload_text(mut field: Field<'_>, limit: usize, too_long: &'static str) -> Result<String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await? {
        if bytes.len() + chunk.len() > limit {
            return Err(ApiError::bad_request(too_long));
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| ApiError::bad_request("Upload fields must be valid text."))
}

fn valid_upload_folder(path: &str) -> bool {
    path.len() <= MAX_FOLDER_BYTES
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path.split('/').all(|component| {
            !matches!(component, "" | "." | "..") && component.len() <= MAX_FILENAME_BYTES
        })
}

async fn insert_files(
    transaction: &mut SqliteConnection,
    id: &str,
    position: i64,
    batch: Option<&str>,
    received: Vec<UploadedFile>,
) -> Result<()> {
    for (index, file) in received.into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO files (model_id, position, name, size, storage_path, folder)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(position + index as i64)
        .bind(file.name)
        .bind(file.size)
        .bind(batch.map(|batch| format!("{batch}/{index}")))
        .bind(file.folder)
        .execute(&mut *transaction)
        .await?;
    }
    Ok(())
}

struct UploadDirectory {
    directory: Option<TempDir>,
    relative: String,
    state: Arc<AppState>,
}

impl UploadDirectory {
    async fn create(state: Arc<AppState>, model: Option<&str>) -> Result<Self> {
        let random: String = sqlx::query_scalar("SELECT lower(hex(randomblob(16)))")
            .fetch_one(&state.db)
            .await?;
        let (parent, name, relative) = match model {
            Some(id) => {
                let parent = state.files.join(id);
                match fs::symlink_metadata(&parent).await {
                    Ok(metadata) if metadata.is_dir() => {}
                    Ok(_) => {
                        return Err(ApiError::internal("Model storage path is not a directory."));
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => {
                        return Err(MODEL_NOT_FOUND);
                    }
                    Err(error) => return Err(error.into()),
                }
                let name = format!("append-{random}");
                (parent, name.clone(), format!("{id}/{name}"))
            }
            None => {
                let name = format!("model-{random}");
                (state.files.clone(), name.clone(), name)
            }
        };
        let path = parent.join(&name);
        match fs::symlink_metadata(&path).await {
            Ok(_) => return Err(ApiError::internal("Upload storage path already exists.")),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        // Record ownership before touching disk. Startup can then recover this
        // directory even if the process dies during the multipart request.
        queue_storage_deletion(&state.db, &relative, true).await?;
        let directory = match tempfile::Builder::new()
            .prefix(&name)
            .rand_bytes(0)
            .tempdir_in(&parent)
        {
            Ok(directory) => directory,
            Err(error) => {
                if let Err(error) = clear_storage_deletion(&state.db, &relative).await {
                    eprintln!("Could not clear unused upload path {relative}: {error}");
                }
                return Err(match error.kind() {
                    ErrorKind::NotFound if model.is_some() => MODEL_NOT_FOUND,
                    _ => error.into(),
                });
            }
        };
        Ok(Self {
            directory: Some(directory),
            relative,
            state,
        })
    }

    fn path(&self) -> &FsPath {
        self.directory.as_ref().unwrap().path()
    }

    fn name(&self) -> &str {
        self.path().file_name().unwrap().to_str().unwrap()
    }

    async fn commit(mut self, mut transaction: Transaction<'static, Sqlite>) -> Result<()> {
        clear_storage_deletion(&mut *transaction, &self.relative).await?;
        let directory = self.directory.take().unwrap();
        let state = self.state.clone();
        // Keep the originals before attempting the commit. The catalog entries
        // and cleanup record change together even if the request is cancelled.
        tokio::spawn(async move {
            let _path = directory.keep();
            transaction.commit().await?;
            state.thumbnail_work.notify_one();
            Ok::<_, sqlx::Error>(())
        })
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::from)
    }
}

impl Drop for UploadDirectory {
    fn drop(&mut self) {
        if let Some(directory) = self.directory.take() {
            if let Err(error) = directory.close()
                && error.kind() != ErrorKind::NotFound
            {
                eprintln!("Could not remove staged upload {}: {error}", self.relative);
                return;
            }
            let state = self.state.clone();
            let relative = std::mem::take(&mut self.relative);
            tokio::spawn(async move {
                if let Err(error) = clear_storage_deletion(&state.db, &relative).await {
                    eprintln!("Could not clear staged upload {relative}: {error}");
                }
            });
        }
    }
}

#[cfg(test)]
mod cover_tests {
    use super::*;
    use sqlx::{
        migrate::Migrate,
        sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    };

    #[test]
    fn cover_update_requires_an_explicit_choice() {
        assert!(serde_json::from_str::<CoverUpdate>("{}").is_err());
        let reset: CoverUpdate = serde_json::from_str(r#"{"file_id":null}"#).unwrap();
        assert_eq!(reset.file_id, None);
    }

    #[tokio::test]
    async fn cover_selection_respects_eligibility_and_resets_on_deletion() {
        let root = tempfile::tempdir().unwrap();
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                "sqlite::memory:"
                    .parse::<SqliteConnectOptions>()
                    .unwrap()
                    .foreign_keys(true),
            )
            .await
            .unwrap();
        let migrator = sqlx::migrate!();
        {
            let mut connection = db.acquire().await.unwrap();
            connection.ensure_migrations_table().await.unwrap();
            for migration in migrator.iter().filter(|migration| migration.version < 10) {
                connection.apply(migration).await.unwrap();
            }
        }
        sqlx::query("INSERT INTO models (id, title) VALUES ('first', 'First'), ('other', 'Other')")
            .execute(&db)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO files (id, model_id, position, name, size) VALUES
             (1, 'first', 0, 'part.stl', 8),
             (2, 'first', 1, 'oversized.png', ?),
             (3, 'first', 2, 'first.png', 8),
             (4, 'first', 3, 'manual.JPEG', ?),
             (5, 'first', 4, 'notes.txt', 8),
             (6, 'other', 0, 'other.webp', 8)",
        )
        .bind(MAX_IMAGE_PREVIEW_BYTES + 1)
        .bind(MAX_IMAGE_PREVIEW_BYTES)
        .execute(&db)
        .await
        .unwrap();
        migrator.run(&db).await.unwrap();
        let state = Arc::new(AppState {
            db,
            files: root.path().to_owned(),
            upload_slots: Semaphore::new(2),
            archive_slots: Arc::new(Semaphore::new(1)),
            storage_cleanup: Arc::new(RwLock::new(())),
            thumbnail_work: Notify::new(),
            ai: None,
        });
        let set = |file_id| {
            set_cover(
                State(state.clone()),
                Path("first".into()),
                HeaderMap::new(),
                Json(CoverUpdate { file_id }),
            )
        };
        let covers = || {
            let state = state.clone();
            async move {
                let Json(model) = detail(State(state.clone()), Path("first".into()))
                    .await
                    .map_err(|error| error.0)
                    .unwrap();
                let Json(page) = list(State(state), Query(serde_json::from_str("{}").unwrap()))
                    .await
                    .map_err(|error| error.0)
                    .unwrap();
                let card = page.models.iter().find(|card| card.id == "first").unwrap();
                assert_eq!(card.preview_file.as_ref().map(|file| file.id), Some(1));
                (model.cover_file_id, card.preview_image_id)
            }
        };
        let remove = |file_id| {
            delete_file(
                State(state.clone()),
                Path(("first".into(), file_id)),
                HeaderMap::new(),
            )
        };
        assert_eq!(covers().await, (None, Some(3)));
        assert_eq!(
            set(Some(4)).await.map_err(|error| error.0),
            Ok(StatusCode::NO_CONTENT)
        );
        assert_eq!(covers().await, (Some(4), Some(4)));

        for invalid in [1, 2, 5, 6, 99] {
            assert_eq!(
                set(Some(invalid)).await.map_err(|error| error.0),
                Err(StatusCode::BAD_REQUEST)
            );
        }
        for invalid in [6, 99] {
            let error = sqlx::query("UPDATE model_covers SET file_id = ? WHERE model_id = 'first'")
                .bind(invalid)
                .execute(&state.db)
                .await
                .unwrap_err();
            assert!(
                error
                    .as_database_error()
                    .unwrap()
                    .is_foreign_key_violation()
            );
        }
        assert_eq!(covers().await, (Some(4), Some(4)));

        assert!(set(None).await.is_ok());
        assert_eq!(covers().await, (None, Some(3)));
        assert!(set(Some(3)).await.is_ok());
        assert!(set(Some(4)).await.is_ok());
        assert!(remove(4).await.is_ok());
        assert_eq!(covers().await, (None, Some(3)));
        assert!(remove(3).await.is_ok());
        assert_eq!(covers().await, (None, None));

        assert!(
            set_cover(
                State(state.clone()),
                Path("other".into()),
                HeaderMap::new(),
                Json(CoverUpdate { file_id: Some(6) }),
            )
            .await
            .is_ok()
        );
        assert!(
            delete_model(State(state.clone()), Path("other".into()), HeaderMap::new())
                .await
                .is_ok()
        );
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM model_covers")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }
}

#[cfg(test)]
mod storage_tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    #[tokio::test]
    async fn startup_reclaims_only_unpublished_uploads() {
        let root = tempfile::tempdir().unwrap();
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!().run(&db).await.unwrap();
        let state = Arc::new(AppState {
            db,
            files: root.path().to_owned(),
            upload_slots: Semaphore::new(2),
            archive_slots: Arc::new(Semaphore::new(1)),
            storage_cleanup: Arc::new(RwLock::new(())),
            thumbnail_work: Notify::new(),
            ai: None,
        });
        let model = UploadDirectory::create(state.clone(), None)
            .await
            .unwrap_or_else(|error| panic!("{}", error.1));
        let id = model.name().to_owned();
        let original = model.path().join("0");
        fs::write(&original, b"original").await.unwrap();
        let mut transaction = state.db.begin().await.unwrap();
        sqlx::query("INSERT INTO models (id, title) VALUES (?, 'Model')")
            .bind(&id)
            .execute(&mut *transaction)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO files (model_id, position, name, size) VALUES (?, 0, 'part.stl', 8)",
        )
        .bind(&id)
        .execute(&mut *transaction)
        .await
        .unwrap();
        model
            .commit(transaction)
            .await
            .unwrap_or_else(|error| panic!("{}", error.1));

        let unrelated = root.path().join("model-AbCdEfGhIjKlMnOp");
        fs::create_dir(&unrelated).await.unwrap();
        fs::write(unrelated.join("0"), b"untracked").await.unwrap();

        let mut staged = Vec::new();
        for parent in [None, Some(id.as_str())] {
            let mut upload = UploadDirectory::create(state.clone(), parent)
                .await
                .unwrap_or_else(|error| panic!("{}", error.1));
            fs::write(upload.path().join("0"), b"partial")
                .await
                .unwrap();
            // A process crash skips the destructor, leaving both the directory and its record.
            staged.push(upload.directory.take().unwrap().keep());
        }
        for _ in 0..2 {
            resume_storage_deletions(&state).await.unwrap();
            for directory in &staged {
                assert!(!fs::try_exists(directory).await.unwrap());
            }
            assert_eq!(fs::read(&original).await.unwrap(), b"original");
            assert_eq!(fs::read(unrelated.join("0")).await.unwrap(), b"untracked");
            let pending: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pending_storage_deletions")
                .fetch_one(&state.db)
                .await
                .unwrap();
            assert_eq!(pending, 0);
        }
    }

    #[test]
    fn storage_lock_excludes_another_instance_until_released() {
        let config = tempfile::tempdir().unwrap();
        let database = config.path().join("library.sqlite3");
        let lock = lock_storage(&database).unwrap();
        assert_eq!(
            lock_storage(&database).unwrap_err().kind(),
            ErrorKind::WouldBlock
        );
        drop(lock);
        assert!(lock_storage(&database).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn staged_batch_cleanup_cannot_follow_model_symlink() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let batch = outside.path().join("append-owned");
        fs::create_dir(&batch).await.unwrap();
        fs::write(batch.join("0"), b"outside").await.unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("model-owned")).unwrap();

        let relative = FsPath::new("model-owned/append-owned");
        assert!(
            remove_deleted_storage(root.path(), relative, true)
                .await
                .is_err()
        );
        assert_eq!(fs::read(batch.join("0")).await.unwrap(), b"outside");
    }
}

async fn write_upload_file(
    mut field: Field<'_>,
    path: PathBuf,
    relative_path: Option<String>,
) -> Result<UploadedFile> {
    let (folder, name) = match relative_path.as_deref() {
        Some(label) => label
            .rsplit_once('/')
            .map_or((None, label), |(folder, name)| (Some(folder), name)),
        None => (None, field.file_name().unwrap_or_default()),
    };
    if folder.is_some_and(|folder| !valid_upload_folder(folder)) {
        return Err(ApiError::bad_request(
            "Choose files with valid relative folder paths.",
        ));
    }
    if name.len() > MAX_FILENAME_BYTES
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request("Choose files with valid filenames."));
    }
    let format = FileFormat::from_name(name).ok_or(ApiError::bad_request(
        "Choose STL, 3MF, STEP, STP, SolidCraft (.sc), PNG, JPEG, WebP, GIF, TXT, or Markdown files.",
    ))?;
    let name = name.to_owned();

    let mut output = fs::File::create(path).await?;
    let mut size = 0;
    let mut prefix = [0u8; 84];
    let mut prefix_len = 0;
    while let Some(chunk) = field.chunk().await? {
        size += chunk.len() as i64;
        if size > MAX_FILE_BYTES {
            return Err(ApiError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "A file exceeds 128 MiB.",
            ));
        }
        let count = chunk.len().min(prefix.len() - prefix_len);
        prefix[prefix_len..prefix_len + count].copy_from_slice(&chunk[..count]);
        prefix_len += count;
        output.write_all(&chunk).await?;
    }
    if !format.matches_header(&prefix[..prefix_len], size) {
        return Err(ApiError::bad_request(
            "One of the files is empty or does not match its extension.",
        ));
    }
    output.flush().await?;
    output.sync_all().await?;
    Ok(UploadedFile {
        name,
        size,
        format,
        folder: folder.map(str::to_owned),
    })
}

#[derive(sqlx::FromRow)]
struct StoredFile {
    model_id: String,
    name: String,
    size: i64,
    folder: Option<String>,
    storage_path: String,
}

impl StoredFile {
    fn path(&self, root: &FsPath) -> PathBuf {
        root.join(&self.model_id).join(&self.storage_path)
    }
}

pub async fn download(State(state): SharedState, Path(id): Path<i64>) -> Result<Response> {
    let original: StoredFile = sqlx::query_as(&format!(
        "SELECT model_id, name, size, folder, {FILE_STORAGE_PATH} AS storage_path FROM files WHERE id = ?"
    ))
    .bind(id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(FILE_NOT_FOUND)?;
    let file = fs::File::open(original.path(&state.files))
        .await
        .map_err(|error| match error.kind() {
            ErrorKind::NotFound => FILE_NOT_FOUND,
            _ => error.into(),
        })?;
    Ok(download_response(
        &original.name,
        FileFormat::from_name(&original.name)
            .map_or("application/octet-stream", |format| format.content_type()),
        Some(u64::try_from(original.size).map_err(ApiError::internal)?),
        Body::from_stream(ReaderStream::new(file)),
    ))
}

fn download_response(name: &str, content_type: &str, size: Option<u64>, body: Body) -> Response {
    let disposition = format!(
        "attachment; filename*=UTF-8''{}",
        utf8_percent_encode(name, NON_ALPHANUMERIC)
    );
    let mut response = (
        [
            (header::CONTENT_TYPE, content_type.to_owned()),
            (header::CONTENT_DISPOSITION, disposition),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        ],
        body,
    )
        .into_response();
    if let Some(size) = size {
        response
            .headers_mut()
            .insert(header::CONTENT_LENGTH, size.into());
    }
    response
}
