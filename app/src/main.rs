use axum::{Router, routing::get};
use tokio::signal::unix::{SignalKind, signal};

fn app(version: String) -> Router {
    let greeting = format!("Hello from Rust on AWS!\nversion: {version}\n");
    Router::new()
        .route("/", get(move || async move { greeting }))
        .route("/health", get(|| async { "ok" }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let version = std::env::var("APP_VERSION").unwrap_or_else(|_| "dev".into());
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".into());
    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}")).await?;
    let mut terminate = signal(SignalKind::terminate())?;

    println!("listening on {}", listener.local_addr()?);
    axum::serve(listener, app(version))
        .with_graceful_shutdown(async move {
            terminate.recv().await;
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    async fn fetch(path: &str) -> (StatusCode, String) {
        let request = Request::get(path).body(Body::empty()).unwrap();
        let response = app("abc123".into()).oneshot(request).await.unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn root_says_hello_with_version() {
        let (status, body) = fetch("/").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, "Hello from Rust on AWS!\nversion: abc123\n");
    }

    #[tokio::test]
    async fn health_is_ok() {
        assert_eq!(fetch("/health").await, (StatusCode::OK, "ok".into()));
    }

    #[tokio::test]
    async fn unknown_path_is_not_found() {
        assert_eq!(fetch("/nope").await.0, StatusCode::NOT_FOUND);
    }
}
