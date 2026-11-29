use super::{Result, SharedState};
use axum::{Json, extract::State};
use serde::Serialize;

#[derive(Serialize)]
struct FileUsage {
    file_count: i64,
    logical_bytes: i64,
}

#[derive(Serialize)]
pub struct StorageUsage {
    total: FileUsage,
    geometry: FileUsage,
    attachments: FileUsage,
}

pub async fn usage(State(state): SharedState) -> Result<Json<StorageUsage>> {
    // Classify by the same extensions as the library's geometry previews.
    // The files table tracks original sizes, not filesystem allocation.
    let (file_count, logical_bytes, geometry_count, geometry_bytes): (i64, i64, i64, i64) =
        sqlx::query_as(
            "WITH originals AS (
                 SELECT size, lower(name) GLOB '*.stl' OR lower(name) GLOB '*.3mf'
                     OR lower(name) GLOB '*.step' OR lower(name) GLOB '*.stp' AS is_geometry
                 FROM files
             )
             SELECT COUNT(*), COALESCE(SUM(size), 0),
                 COUNT(*) FILTER (WHERE is_geometry),
                 COALESCE(SUM(size) FILTER (WHERE is_geometry), 0)
             FROM originals",
        )
        .fetch_one(&state.db)
        .await?;

    Ok(Json(StorageUsage {
        total: FileUsage {
            file_count,
            logical_bytes,
        },
        geometry: FileUsage {
            file_count: geometry_count,
            logical_bytes: geometry_bytes,
        },
        attachments: FileUsage {
            file_count: file_count - geometry_count,
            logical_bytes: logical_bytes - geometry_bytes,
        },
    }))
}
