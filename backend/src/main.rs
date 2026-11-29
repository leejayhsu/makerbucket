mod config;
mod library;
mod name_sort;
mod thumbnail_render;

use axum::{
    Json, Router,
    extract::DefaultBodyLimit,
    handler::Handler,
    routing::{delete, get, get_service, post, put},
};
use library::{AppState, organization, tag_merge, thumbnails};
use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::{path::Path, sync::Arc};
use tokio::{
    net::TcpListener,
    signal,
    sync::{Notify, RwLock, Semaphore},
};
use tower_http::services::{ServeDir, ServeFile};

#[derive(Serialize)]
struct Health {
    status: &'static str,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(thumbnails::RENDER_COMMAND.as_ref()) {
        let format = args.next().ok_or("Missing thumbnail format")?;
        let path = args.next().ok_or("Missing thumbnail source")?;
        return thumbnail_render::write(
            format.to_str().ok_or("Invalid thumbnail format")?,
            Path::new(&path),
        );
    }
    serve()
}

#[tokio::main(worker_threads = 2)]
async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let config = config::Config::load().await?;
    let listener = TcpListener::bind(config.listen).await?;
    let _storage_lock = library::lock_storage(&config.database)?;
    let db = SqlitePoolOptions::new()
        .max_connections(4)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(config.database)
                .create_if_missing(true)
                .foreign_keys(true)
                .journal_mode(SqliteJournalMode::Wal)
                .collation("NATURAL_NAME", name_sort::compare),
        )
        .await?;
    sqlx::migrate!().run(&db).await?;

    let state = Arc::new(AppState {
        db,
        files: config.library,
        upload_slots: Semaphore::new(2),
        archive_slots: Arc::new(Semaphore::new(1)),
        storage_cleanup: Arc::new(RwLock::new(())),
        thumbnail_work: Notify::new(),
        ai: config.ai,
    });
    library::resume_storage_deletions(&state).await?;
    let worker = tokio::spawn(thumbnails::work(state.clone(), std::env::current_exe()?));
    let upload_limit = DefaultBodyLimit::max(256 * 1024 * 1024);
    let api = Router::new()
        .route("/health", get(|| async { Json(Health { status: "ok" }) }))
        .route("/storage", get(library::storage::usage))
        .route(
            "/models",
            get(library::list).post(library::upload.layer(upload_limit)),
        )
        .route(
            "/models/category",
            post(library::assign_category).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/models/tags",
            post(library::add_tags).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/models/{id}",
            get(library::detail)
                .patch(library::update_metadata)
                .delete(library::delete_model),
        )
        .route("/models/{id}/favorite", put(library::set_favorite))
        .route("/models/{id}/cover", put(library::set_cover))
        .route(
            "/models/{id}/files",
            post(library::append_files.layer(upload_limit)),
        )
        .route("/models/{id}/files/{file_id}", delete(library::delete_file))
        .route(
            "/models/{id}/download.zip",
            get(library::archive::download).head(library::archive::head),
        )
        .route("/organization", get(organization::status))
        .route(
            "/models/{id}/organization",
            post(organization::suggest)
                .patch(organization::apply)
                .layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route("/files/{id}", get(library::download))
        .route("/thumbnails/{id}", get(thumbnails::get))
        .route("/tags", get(library::list_tags).post(library::create_tag))
        .route(
            "/tags/merge/preview",
            post(tag_merge::preview).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/tags/merge",
            post(tag_merge::apply).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/tags/{id}",
            axum::routing::patch(library::rename_tag).delete(library::delete_tag),
        )
        .route(
            "/categories",
            get(library::list_categories).post(library::create_category),
        )
        .route(
            "/categories/{id}",
            get(library::get_category)
                .patch(library::rename_category)
                .delete(library::delete_category),
        )
        .with_state(state);

    let index = get_service(ServeFile::new(config.web.join("index.html")));
    let app = Router::new()
        .nest("/api", api)
        .route("/", index.clone())
        .route("/tags", index.clone())
        .route("/categories", index.clone())
        .route("/storage", index.clone())
        .route("/models/{id}", index)
        .nest_service("/assets", ServeDir::new(config.web.join("assets")));

    println!("Makerbucket listening on http://{}", listener.local_addr()?);
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await;
    worker.abort();
    let _ = worker.await;
    result?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("listen for SIGTERM");
        tokio::select! {
            _ = signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    let _ = signal::ctrl_c().await;
}
