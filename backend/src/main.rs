mod library;

use axum::{
    Json, Router,
    extract::DefaultBodyLimit,
    handler::Handler,
    routing::{get, get_service},
};
use library::AppState;
use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::{env, net::SocketAddr, path::PathBuf};
use tokio::{fs, net::TcpListener, signal, sync::Semaphore};
use tower_http::services::{ServeDir, ServeFile};

#[derive(Serialize)]
struct Health {
    status: &'static str,
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listen: SocketAddr = env::var("MAKERBUCKET_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:28473".into())
        .parse()?;
    let data = env::var_os("MAKERBUCKET_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data"));
    let web = env::var_os("MAKERBUCKET_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("frontend/dist"));

    let listener = TcpListener::bind(listen).await?;
    let files = data.join("files");
    fs::create_dir_all(&files).await?;
    let db = SqlitePoolOptions::new()
        .max_connections(4)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(data.join("library.sqlite3"))
                .create_if_missing(true)
                .foreign_keys(true)
                .journal_mode(SqliteJournalMode::Wal),
        )
        .await?;
    sqlx::migrate!().run(&db).await?;

    let state = AppState {
        db,
        files,
        upload_slots: Semaphore::new(2),
    };
    let api = Router::new()
        .route("/health", get(|| async { Json(Health { status: "ok" }) }))
        .route(
            "/models",
            get(library::list)
                .post(library::upload.layer(DefaultBodyLimit::max(256 * 1024 * 1024))),
        )
        .route(
            "/models/{id}",
            get(library::detail).patch(library::update_metadata),
        )
        .route("/files/{id}", get(library::download))
        .route("/tags", get(library::list_tags).post(library::create_tag))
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
        .with_state(std::sync::Arc::new(state));

    let index = get_service(ServeFile::new(web.join("index.html")));
    let app = Router::new()
        .nest("/api", api)
        .route("/", index.clone())
        .route("/tags", index.clone())
        .route("/categories", index.clone())
        .route("/models/{id}", index)
        .nest_service("/assets", ServeDir::new(web.join("assets")));

    println!("Makerbucket listening on http://{}", listener.local_addr()?);
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await?;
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
