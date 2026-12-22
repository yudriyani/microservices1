import os

from app import create_app
from app.consumer import start_in_background
from app.event_store import ReviewEventStore

app = create_app()

if __name__ == "__main__":
    start_in_background(ReviewEventStore())
    app.run(
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "3002")),
        debug=app.debug,
        use_reloader=False,
    )