use super::{
    ApiError, FILE_STORAGE_PATH, MODEL_NOT_FOUND, Result, SharedState, StoredFile,
    download_response,
};
use axum::{
    body::{Body, Bytes},
    extract::{Path, State},
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use caseless::Caseless;
use futures_util::{StreamExt, stream};
use sqlx::SqliteConnection;
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    fs::File,
    io::{Read, Seek, Write},
    path::Path as FsPath,
};
use tokio::{fs, sync::oneshot, task};
use tokio_util::io::ReaderStream;
use unicode_normalization::UnicodeNormalization;
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const MAX_NAME_BYTES: usize = 255;

pub async fn head(State(state): SharedState, Path(id): Path<String>) -> Result<Response> {
    let title = model_title(&mut *state.db.acquire().await?, &id).await?;
    // The exact Content-Length is only known after writing the archive.
    let body = Body::from_stream(stream::empty::<std::result::Result<Bytes, Infallible>>());
    Ok(archive_response(&title, None, body))
}

pub async fn download(State(state): SharedState, Path(id): Path<String>) -> Result<Response> {
    let permit = state
        .archive_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Another ZIP download is in progress. Try again shortly.",
            )
        })?;

    // Take a consistent catalog snapshot and prevent physical deletion until all
    // of its originals have been copied. No database connection is held while copying.
    let cleanup_guard = state.storage_cleanup.clone().read_owned().await;
    let mut snapshot = state.db.begin().await?;
    let title = model_title(&mut snapshot, &id).await?;
    let originals: Vec<StoredFile> = sqlx::query_as(&format!(
        "SELECT model_id, name, size, folder, {FILE_STORAGE_PATH} AS storage_path
         FROM files WHERE model_id = ? ORDER BY position, id"
    ))
    .bind(&id)
    .fetch_all(&mut *snapshot)
    .await?;
    snapshot.commit().await?;

    // Dropping the request closes this channel, even if the blocking task has
    // already started. The task checks between chunks and owns its slot until it stops.
    let (cancel_check, request_guard) = oneshot::channel();
    let (file, size, permit) = task::spawn_blocking(move || {
        let archive = build_archive(&state.files, originals, &cancel_check);
        drop(cleanup_guard);
        archive.map(|(file, size)| (file, size, permit))
    })
    .await
    .map_err(ApiError::internal)??;
    drop(request_guard);

    let reader = ReaderStream::new(fs::File::from_std(file));
    let body = Body::from_stream(stream::unfold(
        (reader, permit),
        async |(mut reader, permit)| reader.next().await.map(|chunk| (chunk, (reader, permit))),
    ));
    Ok(archive_response(&title, Some(size), body))
}

async fn model_title(connection: &mut SqliteConnection, id: &str) -> Result<String> {
    sqlx::query_scalar("SELECT title FROM models WHERE id = ?")
        .bind(id)
        .fetch_optional(connection)
        .await?
        .ok_or(MODEL_NOT_FOUND)
}

fn archive_response(title: &str, size: Option<u64>, body: Body) -> Response {
    let name = with_suffix(&portable_stem(title, "model"), ".zip", "");
    let mut response = download_response(&name, "application/zip", size, body);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn build_archive(
    root: &FsPath,
    originals: Vec<StoredFile>,
    cancel_check: &oneshot::Sender<()>,
) -> Result<(File, u64)> {
    if cancel_check.is_closed() {
        return Err(cancelled());
    }
    // Seekable, automatically cleaned up, and on the same writable filesystem
    // as the originals. Stored entries need no compression buffers or data descriptors.
    let mut zip = ZipWriter::new(tempfile::tempfile_in(root)?);
    let mut names = ArchiveDirectory::default();
    let mut buffer = vec![0; 64 * 1024];
    for original in originals {
        if cancel_check.is_closed() {
            return Err(cancelled());
        }
        let mut source = File::open(original.path(root))?;
        let size = u64::try_from(original.size).map_err(ApiError::internal)?;
        let metadata = source.metadata()?;
        if !metadata.is_file() || metadata.len() != size {
            return Err(ApiError::internal("Original file has changed on disk."));
        }
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .large_file(size >= u64::from(u32::MAX));
        zip.start_file(
            names.file_path(original.folder.as_deref(), &original.name),
            options,
        )
        .map_err(ApiError::internal)?;
        let mut remaining = size;
        while remaining != 0 {
            if cancel_check.is_closed() {
                return Err(cancelled());
            }
            let count = remaining.min(buffer.len() as u64) as usize;
            source.read_exact(&mut buffer[..count])?;
            zip.write_all(&buffer[..count])?;
            remaining -= count as u64;
        }
    }
    // zip also writes the ZIP64 central directory when aggregate offsets exceed 4 GiB.
    let mut file = zip.finish().map_err(ApiError::internal)?;
    let size = file.metadata()?.len();
    file.rewind()?;
    Ok((file, size))
}

fn cancelled() -> ApiError {
    ApiError(StatusCode::SERVICE_UNAVAILABLE, "ZIP download cancelled.")
}

#[derive(Default)]
struct ArchiveDirectory {
    used: HashSet<String>,
    folders: HashMap<String, (String, ArchiveDirectory)>,
}

impl ArchiveDirectory {
    fn file_path(&mut self, folder: Option<&str>, label: &str) -> String {
        let mut directory = self;
        let mut path = String::new();
        if let Some(folder) = folder {
            for component in folder.split('/') {
                // Reuse a directory for the exact same source label. Files and
                // directories share a namespace on the extraction filesystem.
                let (name, child) = directory
                    .folders
                    .entry(component.to_owned())
                    .or_insert_with(|| {
                        let stem = portable_stem(component, "folder");
                        let name = unique_name(&stem, "", &mut directory.used);
                        (name, ArchiveDirectory::default())
                    });
                path.push_str(name);
                path.push('/');
                directory = child;
            }
        }
        path.push_str(&entry_name(label, &mut directory.used));
        path
    }
}

fn entry_name(label: &str, used: &mut HashSet<String>) -> String {
    // All supported upload extensions are ASCII and at most four letters.
    let (stem, extension) = label
        .rsplit_once('.')
        .filter(|(_, extension)| {
            !extension.is_empty()
                && extension.len() <= 4
                && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .map_or((label, ""), |(stem, _)| (stem, &label[stem.len()..]));
    let stem = portable_stem(stem, "file");
    unique_name(&stem, extension, used)
}

fn unique_name(stem: &str, extension: &str, used: &mut HashSet<String>) -> String {
    let mut name = with_suffix(stem, extension, "");
    let mut number = 2;
    // Account for both Unicode caseless comparison and filesystems that uppercase names.
    while !used.insert(
        name.chars()
            .nfd()
            .default_case_fold()
            .flat_map(char::to_uppercase)
            .nfd()
            .collect(),
    ) {
        name = with_suffix(stem, extension, &format!(" ({number})"));
        number += 1;
    }
    name
}

fn portable_stem(label: &str, fallback: &str) -> String {
    let cleaned: String = label
        .chars()
        .map(|ch| {
            if ch.is_control() || "/\\:<>\"|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let stem = cleaned.trim_matches([' ', '.']);
    if stem.is_empty() {
        return fallback.to_owned();
    }
    let device = stem.split('.').next().unwrap().trim_end_matches(' ');
    match device.to_ascii_uppercase().as_str() {
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" => format!("_{stem}"),
        device
            if device
                .strip_prefix("COM")
                .or_else(|| device.strip_prefix("LPT"))
                .is_some_and(|number| {
                    matches!(number.as_bytes(), [b'0'..=b'9']) || matches!(number, "¹" | "²" | "³")
                }) =>
        {
            format!("_{stem}")
        }
        _ => stem.to_owned(),
    }
}

fn with_suffix(stem: &str, extension: &str, suffix: &str) -> String {
    let limit = MAX_NAME_BYTES - extension.len() - suffix.len();
    let stem = stem[..stem.floor_char_boundary(limit)].trim_end_matches([' ', '.']);
    format!("{stem}{suffix}{extension}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_names_are_flat_portable_and_unique() {
        let mut used = HashSet::new();
        for (label, expected) in [
            ("Part.stl", "Part.stl"),
            ("PART.STL", "PART (2).STL"),
            ("Part (2).stl", "Part (2) (2).stl"),
            ("Café.txt", "Café.txt"),
            ("Cafe\u{301}.TXT", "Cafe\u{301} (2).TXT"),
            ("I.stl", "I.stl"),
            ("ı.STL", "ı (2).STL"),
            ("../NUL.txt", "_NUL.txt"),
            ("NUL.txt", "_NUL (2).txt"),
            ("COM².part.stl", "_COM².part.stl"),
            (r"C:\part?.stl", "C__part_.stl"),
            (".stl", "file.stl"),
        ] {
            assert_eq!(entry_name(label, &mut used), expected);
        }
    }

    #[test]
    fn nested_entries_keep_distinct_portable_paths() {
        let mut names = ArchiveDirectory::default();
        for (folder, label, expected) in [
            (None, "left.stl", "left.stl"),
            (None, "part.stl", "part.stl"),
            (
                Some("left.stl/CON"),
                "part.stl",
                "left.stl (2)/_CON/part.stl",
            ),
            (
                Some("left.stl/CON"),
                "PART.STL",
                "left.stl (2)/_CON/PART (2).STL",
            ),
            (Some("LEFT.STL"), "part.stl", "LEFT.STL (3)/part.stl"),
            (Some("right/sub"), "part.stl", "right/sub/part.stl"),
            (Some("right"), "sub.txt", "right/sub.txt"),
            (
                Some("right/sub.txt"),
                "part.stl",
                "right/sub.txt (2)/part.stl",
            ),
        ] {
            assert_eq!(names.file_path(folder, label), expected);
        }
    }

    #[test]
    fn numbering_long_names_keeps_whole_characters_and_the_extension() {
        let label = format!("{}.stl", "é".repeat(125));
        let mut used = HashSet::new();
        assert_eq!(entry_name(&label, &mut used), label);
        let numbered = entry_name(&label, &mut used);
        assert!(numbered.len() <= MAX_NAME_BYTES);
        assert_eq!(numbered, format!("{} (2).stl", "é".repeat(123)));
    }
}
