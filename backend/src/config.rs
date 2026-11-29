use crate::library::organization::{Ai, AiSettings};
use serde::Deserialize;
use std::{env, io, net::SocketAddr, path::PathBuf};
use tokio::fs;

pub struct Config {
    pub listen: SocketAddr,
    pub database: PathBuf,
    pub library: PathBuf,
    pub web: PathBuf,
    pub ai: Option<Ai>,
}

#[derive(Default, Deserialize)]
struct Settings {
    listen: Option<SocketAddr>,
    web_dir: Option<PathBuf>,
    ai: Option<AiSettings>,
}

impl Config {
    pub async fn load() -> Result<Self, Box<dyn std::error::Error>> {
        let data = env::var_os("MAKERBUCKET_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("data"));
        let config = env::var_os("MAKERBUCKET_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| data.clone());

        let settings_path = config.join("settings.toml");
        let settings: Settings = match fs::read_to_string(&settings_path).await {
            Ok(contents) => toml::from_str(&contents)
                .map_err(|error| format!("Invalid {}: {error}", settings_path.display()))?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Settings::default(),
            Err(error) => {
                return Err(format!("Could not read {}: {error}", settings_path.display()).into());
            }
        };

        let listen = match env::var("MAKERBUCKET_LISTEN") {
            Ok(value) => value
                .parse()
                .map_err(|error| format!("Invalid MAKERBUCKET_LISTEN: {error}"))?,
            Err(env::VarError::NotPresent) => {
                settings.listen.unwrap_or(([127, 0, 0, 1], 28473).into())
            }
            Err(error) => return Err(format!("Invalid MAKERBUCKET_LISTEN: {error}").into()),
        };
        let web = env::var_os("MAKERBUCKET_WEB_DIR")
            .map(PathBuf::from)
            .or(settings.web_dir)
            .unwrap_or_else(|| PathBuf::from("frontend/dist"));

        let library = match env::var_os("MAKERBUCKET_LIBRARY_DIR") {
            Some(path) => {
                let path = PathBuf::from(path);
                let metadata = fs::metadata(&path).await.map_err(|error| {
                    format!(
                        "Could not access library directory {}: {error}",
                        path.display()
                    )
                })?;
                if !metadata.is_dir() {
                    return Err(
                        format!("Library path {} is not a directory", path.display()).into(),
                    );
                }
                path
            }
            None => {
                let path = data.join("files");
                fs::create_dir_all(&path).await?;
                path
            }
        };
        fs::create_dir_all(&config).await?;

        Ok(Self {
            listen,
            database: config.join("library.sqlite3"),
            library,
            web,
            ai: settings.ai.map(Ai::new).transpose()?,
        })
    }
}
