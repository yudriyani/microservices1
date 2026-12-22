from app.database import get_collection


class ReviewEventStore:
    def _processed(self):
        return get_collection().database["processed_events"]

    def delete_by_product(self, product_id):
        number = int(product_id)
        query = {"product_id": {"$in": [number, str(number)]}}
        return get_collection().delete_many(query).deleted_count

    def is_processed(self, event_id):
        return self._processed().count_documents({"_id": event_id}, limit=1) > 0

    def mark_processed(self, event_id):
        self._processed().update_one({"_id": event_id}, {"$set": {"done": True}}, upsert=True)