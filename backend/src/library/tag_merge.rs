use super::{ApiError, Result, SharedState, require_same_origin};
use axum::{Json, extract::State, http::HeaderMap, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, types::Json as SqlJson};
use std::collections::HashSet;

const MAX_SOURCES: usize = 24;
const TAGS_CHANGED: ApiError = ApiError(
    StatusCode::CONFLICT,
    "A selected tag was renamed or deleted. Choose the tags again.",
);

#[derive(Deserialize, Serialize)]
struct TagReference {
    id: i64,
    tag: String,
}

#[derive(Deserialize)]
pub struct Selection {
    destination: TagReference,
    sources: Vec<TagReference>,
}

#[derive(Deserialize)]
pub struct ReviewedMerge {
    #[serde(flatten)]
    selection: Selection,
    model_count: i64,
}

#[derive(Serialize)]
pub struct MergeImpact {
    model_count: i64,
}

impl Selection {
    async fn impact(&self, db: &mut SqliteConnection) -> Result<MergeImpact> {
        if self.sources.is_empty() || self.sources.len() > MAX_SOURCES {
            return Err(ApiError::bad_request("Choose 1–24 source tags."));
        }
        let tags: Vec<_> = std::iter::once(&self.destination)
            .chain(&self.sources)
            .collect();
        let unique_ids: HashSet<_> = tags.iter().map(|entry| entry.id).collect();
        if unique_ids.len() != tags.len() {
            return Err(ApiError::bad_request(
                "Choose distinct tags for the destination and sources.",
            ));
        }

        // IDs identify catalog entries even if a deleted name is reused. Exact stored
        // names make a rename invalidate the selection the user saw.
        let matched: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM json_each(?) AS wanted
             JOIN tags t ON t.id = wanted.value ->> 'id' AND t.name = wanted.value ->> 'tag'",
        )
        .bind(SqlJson(&tags))
        .fetch_one(&mut *db)
        .await?;
        if matched != tags.len() as i64 {
            return Err(TAGS_CHANGED);
        }

        let names: Vec<_> = tags.iter().map(|entry| &entry.tag).collect();
        let model_count = sqlx::query_scalar(
            "SELECT COUNT(DISTINCT model_id) FROM model_tags
             WHERE tag IN (SELECT value FROM json_each(?))",
        )
        .bind(SqlJson(&names))
        .fetch_one(db)
        .await?;
        Ok(MergeImpact { model_count })
    }
}

pub async fn preview(
    State(state): SharedState,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> Result<Json<MergeImpact>> {
    require_same_origin(&headers)?;
    let mut transaction = state.db.begin().await?;
    let impact = selection.impact(&mut transaction).await?;
    transaction.commit().await?;
    Ok(Json(impact))
}

pub async fn apply(
    State(state): SharedState,
    headers: HeaderMap,
    Json(input): Json<ReviewedMerge>,
) -> Result<Json<MergeImpact>> {
    require_same_origin(&headers)?;
    let mut transaction = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let selection = input.selection;
    let impact = selection.impact(&mut transaction).await?;
    if impact.model_count != input.model_count {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Tag assignments changed. Review the merge again.",
        ));
    }

    let sources: Vec<_> = selection.sources.iter().map(|entry| &entry.tag).collect();
    sqlx::query(
        "UPDATE models SET revision = revision + 1 WHERE id IN (
             SELECT model_id FROM model_tags WHERE tag IN (SELECT value FROM json_each(?))
         )",
    )
    .bind(SqlJson(&sources))
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "INSERT INTO model_tags (model_id, tag)
         SELECT model_id, ? FROM model_tags WHERE tag IN (SELECT value FROM json_each(?))
         ON CONFLICT (model_id, tag) DO NOTHING",
    )
    .bind(&selection.destination.tag)
    .bind(SqlJson(&sources))
    .execute(&mut *transaction)
    .await?;
    // Remove the links first: revisions have already been bumped once per affected model.
    sqlx::query("DELETE FROM model_tags WHERE tag IN (SELECT value FROM json_each(?))")
        .bind(SqlJson(&sources))
        .execute(&mut *transaction)
        .await?;
    sqlx::query("DELETE FROM tags WHERE name IN (SELECT value FROM json_each(?))")
        .bind(SqlJson(&sources))
        .execute(&mut *transaction)
        .await?;

    transaction.commit().await?;
    Ok(Json(impact))
}
