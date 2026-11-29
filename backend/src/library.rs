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
use sqlx::SqlitePool;
use std::{path::PathBuf, sync::Arc};
use tokio::{fs, io::AsyncWriteExt, sync::Semaphore};
use tokio_util::io::ReaderStream;

const PAGE_SIZE: i64 = 24;
const MAX_FILES: usize = 32;
const MAX_FILE_BYTES: i64 = 128 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 160;
const MAX_NOTES_CHARS: usize = 4000;

pub struct AppState {
    pub db: SqlitePool,
    pub files: PathBuf,
    pub upload_slots: Semaphore,
}

enum ModelFormat {
    Stl,
    ThreeMf,
    Step,
}

impl ModelFormat {
    fn from_name(name: &str) -> Option<Self> {
        match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "stl" => Some(Self::Stl),
            "3mf" => Some(Self::ThreeMf),
            "step" | "stp" => Some(Self::Step),
            _ => None,
        }
    }

    fn content_type(&self) -> &'static str {
        match self {
            Self::Stl => "model/stl",
            Self::ThreeMf => "model/3mf",
            Self::Step => "model/step",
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
        }
    }
}

type SharedState = State<Arc<AppState>>;
type Result<T> = std::result::Result<T, ApiError>;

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
    file_count: i64,
}

#[derive(Serialize, sqlx::FromRow)]
struct ModelFile {
    id: i64,
    name: String,
    size: i64,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ModelMetadata {
    id: String,
    title: String,
    notes: String,
    revision: i64,
}

#[derive(Serialize)]
pub struct ModelDetail {
    #[serde(flatten)]
    metadata: ModelMetadata,
    files: Vec<ModelFile>,
}

#[derive(Deserialize)]
pub struct MetadataUpdate {
    title: String,
    notes: String,
    revision: i64,
}

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    page: u32,
}

#[derive(Serialize)]
pub struct ModelPage {
    models: Vec<ModelSummary>,
    has_more: bool,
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
    let mut models = sqlx::query_as::<_, ModelSummary>(
        "SELECT m.id, m.title, (SELECT COUNT(*) FROM files WHERE model_id = m.id) AS file_count
         FROM models m
         WHERE ?1 = '' OR instr(lower(m.title), lower(?1)) > 0
         OR instr(lower(m.notes), lower(?1)) > 0 OR EXISTS (
             SELECT 1 FROM files f WHERE f.model_id = m.id AND instr(lower(f.name), lower(?1)) > 0
         )
         ORDER BY m.created_at DESC, m.id DESC LIMIT ?2 OFFSET ?3",
    )
    .bind(search)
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
    let metadata = sqlx::query_as("SELECT id, title, notes, revision FROM models WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "Model not found."))?;
    let files =
        sqlx::query_as("SELECT id, name, size FROM files WHERE model_id = ? ORDER BY position")
            .bind(&id)
            .fetch_all(&state.db)
            .await?;
    Ok(Json(ModelDetail { metadata, files }))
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
    let metadata = sqlx::query_as(
        "UPDATE models SET title = ?, notes = ?, revision = revision + 1
         WHERE id = ? AND revision = ? RETURNING id, title, notes, revision",
    )
    .bind(title)
    .bind(notes)
    .bind(&id)
    .bind(update.revision)
    .fetch_optional(&state.db)
    .await?;
    if let Some(metadata) = metadata {
        return Ok(Json(metadata));
    }

    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM models WHERE id = ?)")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    if exists {
        Err(ApiError(
            StatusCode::CONFLICT,
            "This model was edited elsewhere. Reload before saving again.",
        ))
    } else {
        Err(ApiError(StatusCode::NOT_FOUND, "Model not found."))
    }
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
    mut form: Multipart,
) -> Result<impl IntoResponse> {
    require_same_origin(&headers)?;
    let _permit = state.upload_slots.try_acquire().map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Uploads are busy. Please try again.",
        )
    })?;
    let directory = tempfile::Builder::new()
        .prefix("model-")
        .rand_bytes(16)
        .tempdir_in(&state.files)?;
    let id = directory
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let mut received = Vec::new();
    let mut title = String::new();

    while let Some(mut field) = form.next_field().await? {
        match field.name() {
            Some("title") => {
                let mut bytes = Vec::new();
                while let Some(chunk) = field.chunk().await? {
                    if bytes.len() + chunk.len() > MAX_TITLE_CHARS * 4 {
                        return Err(ApiError::bad_request("Title is limited to 160 characters."));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let value = std::str::from_utf8(&bytes)
                    .map_err(|_| ApiError::bad_request("Title must be valid text."))?
                    .trim();
                if value.chars().count() > MAX_TITLE_CHARS {
                    return Err(ApiError::bad_request("Title is limited to 160 characters."));
                }
                title = value.to_owned();
            }
            Some("files") => {
                if received.len() == MAX_FILES {
                    return Err(ApiError::bad_request("Upload at most 32 files per model."));
                }
                let path = directory.path().join(received.len().to_string());
                received.push(write_model_file(field, path).await?);
            }
            _ => return Err(ApiError::bad_request("Unexpected upload field.")),
        }
    }

    let first = received
        .first()
        .ok_or(ApiError::bad_request("Choose at least one model file."))?;
    if title.is_empty() {
        title = first
            .0
            .rsplit_once('.')
            .map_or(first.0.as_str(), |(stem, _)| stem)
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
    let mut files = Vec::with_capacity(received.len());
    for (position, (name, size)) in received.into_iter().enumerate() {
        let file_id =
            sqlx::query("INSERT INTO files (model_id, position, name, size) VALUES (?, ?, ?, ?)")
                .bind(&id)
                .bind(position as i64)
                .bind(&name)
                .bind(size)
                .execute(&mut *transaction)
                .await?
                .last_insert_rowid();
        files.push(ModelFile {
            id: file_id,
            name,
            size,
        });
    }
    // Finish publishing even if the HTTP request goes away during SQLite's commit.
    tokio::spawn(async move {
        // If shutdown interrupts the commit, leave the originals intact; SQLite may
        // already have published their records.
        let _path = directory.keep();
        transaction.commit().await?;
        Ok::<_, sqlx::Error>((
            StatusCode::CREATED,
            Json(ModelDetail {
                metadata: ModelMetadata {
                    id,
                    title,
                    notes: String::new(),
                    revision: 0,
                },
                files,
            }),
        ))
    })
    .await
    .map_err(ApiError::internal)?
    .map_err(ApiError::from)
}

async fn write_model_file(mut field: Field<'_>, path: PathBuf) -> Result<(String, i64)> {
    let name = field.file_name().unwrap_or_default().to_owned();
    if name.len() > 255 || name.contains(['/', '\\']) || name.chars().any(char::is_control) {
        return Err(ApiError::bad_request("Choose files with valid filenames."));
    }
    let format = ModelFormat::from_name(&name).ok_or(ApiError::bad_request(
        "Choose an STL, 3MF, STEP, or STP file.",
    ))?;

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
            "One of the files does not match its model file extension.",
        ));
    }
    output.flush().await?;
    output.sync_all().await?;
    Ok((name, size))
}

pub async fn download(State(state): SharedState, Path(id): Path<i64>) -> Result<Response> {
    let (model_id, position, name, size): (String, i64, String, i64) =
        sqlx::query_as("SELECT model_id, position, name, size FROM files WHERE id = ?")
            .bind(id)
            .fetch_optional(&state.db)
            .await?
            .ok_or(ApiError(StatusCode::NOT_FOUND, "File not found."))?;
    let file = fs::File::open(state.files.join(model_id).join(position.to_string())).await?;
    let disposition = format!(
        "attachment; filename*=UTF-8''{}",
        utf8_percent_encode(&name, NON_ALPHANUMERIC)
    );
    Ok((
        [
            (
                header::CONTENT_TYPE,
                ModelFormat::from_name(&name)
                    .map_or("application/octet-stream", |format| format.content_type())
                    .to_owned(),
            ),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CONTENT_LENGTH, size.to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        ],
        Body::from_stream(ReaderStream::new(file)),
    )
        .into_response())
}
