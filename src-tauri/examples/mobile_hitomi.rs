//! Keep the standalone development worker on the same implementation as the app.
fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    atsumi_lib::mobile_worker::run(true)
}
