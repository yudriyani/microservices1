import json
import logging
import os
import socket
import threading

import redis

STREAM = os.getenv("EVENT_STREAM", "events:product")
GROUP = os.getenv("EVENT_GROUP", "review-service")
MIN_IDLE_MS = int(os.getenv("EVENT_MIN_IDLE_MS", "30000"))
MAX_DELIVERIES = int(os.getenv("EVENT_MAX_DELIVERIES", "5"))

LEVELS = {"info": logging.INFO, "warn": logging.WARNING, "error": logging.ERROR}


def log(level, msg, **fields):
    logging.getLogger("review-service").log(LEVELS[level], msg, extra={"fields": fields})


class Consumer:
    def __init__(self, client, store):
        self.r = client
        self.store = store
        self.name = f"{socket.gethostname()}-{os.getpid()}"

    def ensure_group(self):
        try:
            self.r.xgroup_create(STREAM, GROUP, id="0", mkstream=True)
            log("info", "group_created", stream=STREAM, group=GROUP)
        except redis.ResponseError as err:
            if "BUSYGROUP" not in str(err):
                raise

    def handle(self, event):
        if event["type"] != "product.deleted":
            return "ignored"
        if self.store.is_processed(event["id"]):
            return "duplicate"
        data = json.loads(event["data"])
        deleted = self.store.delete_by_product(data["product_id"])
        self.store.mark_processed(event["id"])
        log("info", "reviews_deleted", event_id=event["id"], product_id=data["product_id"],
            deleted=deleted, request_id=event["request_id"] or None)
        return "processed"

    def process(self, entry_id, fields):
        try:
            event = {k: fields[k] for k in ("id", "type", "data")}
            event["request_id"] = fields.get("request_id", "")
        except KeyError as err:
            return self.dead_letter(entry_id, fields, f"field wajib tidak ada: {err}")

        try:
            outcome = self.handle(event)
        except Exception as err:
            reason = f"{type(err).__name__}: {err}"
            log("error", "event_failed", entry_id=entry_id, event_id=event["id"],
                request_id=event["request_id"] or None, error=reason)
            info = self.r.xpending_range(STREAM, GROUP, min=entry_id, max=entry_id, count=1)
            delivered = info[0]["times_delivered"] if info else 1
            if delivered >= MAX_DELIVERIES:
                self.dead_letter(entry_id, fields, reason, delivered)
            return

        self.r.xack(STREAM, GROUP, entry_id)
        if outcome != "processed":
            log("info", f"event_{outcome}", entry_id=entry_id, event_id=event["id"])

    def dead_letter(self, entry_id, fields, reason, delivered=1):
        self.r.xadd(STREAM + ":dead", {**fields, "dead_reason": reason, "dead_entry_id": entry_id,
                                       "dead_deliveries": delivered, "dead_group": GROUP})
        self.r.xack(STREAM, GROUP, entry_id)
        log("error", "event_dead_lettered", entry_id=entry_id, reason=reason, deliveries=delivered)

    def run_once(self):
        _, claimed, *_ = self.r.xautoclaim(STREAM, GROUP, self.name,
                                           min_idle_time=MIN_IDLE_MS, start_id="0-0", count=10)
        result = self.r.xreadgroup(GROUP, self.name, {STREAM: ">"}, count=10, block=1000)
        new = result[0][1] if result else []
        for entry_id, fields in claimed + new:
            if fields:
                self.process(entry_id, fields)

    def run_forever(self, stop):
        ready = False
        while not stop.is_set():
            try:
                if not ready:
                    self.ensure_group()
                    ready = True
                    log("info", "consumer_started", stream=STREAM, group=GROUP, consumer=self.name)
                self.run_once()
            except redis.ResponseError as err:
                if "NOGROUP" in str(err) or "UNBLOCKED" in str(err):
                    ready = False
                    log("warn", "group_missing", error=str(err))
                else:
                    log("error", "redis_error", error=str(err))
                stop.wait(2)
            except redis.RedisError as err:
                log("warn", "redis_unavailable", error=str(err))
                stop.wait(2)
            except Exception as err:
                log("error", "consumer_error", error=f"{type(err).__name__}: {err}")
                stop.wait(2)


def start_in_background(store):
    client = redis.Redis.from_url(os.getenv("REDIS_URL", "redis://localhost:6379"),
                                  decode_responses=True)
    consumer = Consumer(client, store)
    threading.Thread(target=consumer.run_forever, args=(threading.Event(),),
                     name="event-consumer", daemon=True).start()
    return consumer