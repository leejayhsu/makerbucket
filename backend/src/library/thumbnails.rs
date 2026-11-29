use super::{
    AppState, FILE_NOT_FOUND, FILE_STORAGE_PATH, FileFormat, Result, SharedState, StoredFile,
};
use axum::{
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
};
use sqlx::SqliteConnection;
use std::{error::Error, path::Path as FsPath, process::Stdio, sync::Arc, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, time};

pub const RENDER_COMMAND: &str = "--render-thumbnail";
const MAX_PNG_BYTES: u64 = 256 * 1024;

pub async fn enqueue(
    tx: &mut SqliteConnection,
    model_id: &str,
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO thumbnails (model_id, file_id)
         SELECT model_id, file_id FROM card_geometry WHERE model_id = ?
         ON CONFLICT(model_id) DO NOTHING",
    )
    .bind(model_id)
    .execute(tx)
    .await?;
    Ok(())
}

pub async fn get(State(state): SharedState, Path(id): Path<i64>) -> Result<Response> {
    let png: Vec<u8> =
        sqlx::query_scalar("SELECT png FROM thumbnails WHERE id = ? AND png IS NOT NULL")
            .bind(id)
            .fetch_optional(&state.db)
            .await?
            .ok_or(FILE_NOT_FOUND)?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "private, max-age=86400"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        png,
    )
        .into_response())
}

#[derive(sqlx::FromRow)]
struct Job {
    id: i64,
    #[sqlx(flatten)]
    original: StoredFile,
}

pub async fn work(state: Arc<AppState>, executable: std::path::PathBuf) {
    let next = format!(
        "SELECT t.id, f.model_id, f.name, f.size, f.folder, {FILE_STORAGE_PATH} AS storage_path
         FROM thumbnails t JOIN files f ON f.id = t.file_id
         WHERE t.finished = 0 ORDER BY t.id LIMIT 1"
    );
    loop {
        match process_next(&state, &executable, &next).await {
            Ok(true) => {}
            Ok(false) => state.thumbnail_work.notified().await,
            Err(error) => {
                eprintln!("Thumbnail queue: {error}");
                time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

async fn process_next(
    state: &AppState,
    executable: &FsPath,
    next: &str,
) -> std::result::Result<bool, sqlx::Error> {
    let Some(job) = sqlx::query_as::<_, Job>(next)
        .fetch_optional(&state.db)
        .await?
    else {
        return Ok(false);
    };
    let png = match render(executable, &state.files, &job.original).await {
        Ok(png) => Some(png),
        Err(error) => {
            eprintln!("Thumbnail {} unavailable: {error}", job.id);
            None
        }
    };
    // The original can be deleted during rendering. Its job is then removed,
    // and the replacement job has a new ID even if SQLite reuses the file ID.
    sqlx::query("UPDATE thumbnails SET png = ?, finished = 1 WHERE id = ?")
        .bind(png)
        .bind(job.id)
        .execute(&state.db)
        .await?;
    Ok(true)
}

async fn render(
    executable: &FsPath,
    root: &FsPath,
    original: &StoredFile,
) -> std::result::Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
    let format = match FileFormat::from_name(&original.name) {
        Some(FileFormat::Stl) => "stl",
        Some(FileFormat::ThreeMf) => "3mf",
        Some(FileFormat::Step) => "step",
        _ => return Err("Unsupported thumbnail format".into()),
    };
    let mut child = Command::new(executable)
        .arg(RENDER_COMMAND)
        .arg(format)
        .arg(original.path(root))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut output = child
        .stdout
        .take()
        .expect("thumbnail stdout is piped")
        .take(MAX_PNG_BYTES + 1);
    let mut png = Vec::new();
    let result = time::timeout(Duration::from_secs(35), async {
        output.read_to_end(&mut png).await?;
        if png.len() as u64 > MAX_PNG_BYTES {
            return Err("Thumbnail exceeded the output limit".into());
        }
        if !child.wait().await?.success() || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("Renderer could not preview this file".into());
        }
        Ok(png)
    })
    .await;
    match result {
        Ok(Ok(png)) => Ok(png),
        Ok(Err(error)) => {
            let _ = child.kill().await;
            Err(error)
        }
        Err(_) => {
            let _ = child.kill().await;
            Err("Renderer timed out".into())
        }
    }
}
