import logging

from dotenv import load_dotenv
from flask import Flask, jsonify
from flask_cors import CORS

from app.database import init_db
from app.observability import install
from app.routes.review_routes import review_bp


def create_app():
    load_dotenv()

    app = Flask(__name__)
    # Log JSON, request ID, access log, dan /health (Bab 8 panduan observability).
    log = install(app, "review-service")
    CORS(app)
    app.logger.setLevel(logging.INFO)

    init_db()
    app.register_blueprint(review_bp)

    @app.errorhandler(404)
    def not_found(_error):
        return jsonify({"message": "Endpoint tidak ditemukan"}), 404

    @app.errorhandler(405)
    def method_not_allowed(_error):
        return jsonify({
            "message": "Method tidak diizinkan untuk endpoint ini"
        }), 405

    return app