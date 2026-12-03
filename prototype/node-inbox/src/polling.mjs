// Telegram may choose a random update_id after a week without new updates.
// A cursor is a short-lived acknowledgement of one durable batch, not a high-water mark.
export class PollCursor {
  constructor(wall = () => Date.now(), monotonic = () => performance.now()) {
    Object.assign(this, { wall, monotonic, next: 0, active: null, stamp: null });
  }
  begin() {
    const stamp = [this.wall(), this.monotonic()];
    const fresh = this.stamp && stamp.every((time, i) =>
      Number.isFinite(time) && time >= this.stamp[i] && time - this.stamp[i] < 3600000);
    const request = { offset: fresh ? this.next : 0, stamp };
    this.active = request;
    return request;
  }
  commit(request, batch, inbox) {
    if (!request || request !== this.active) throw new Error('stale_poll_response');
    // Ingest commits the ENTIRE batch and offset, or neither. No network calls inside.
    inbox.ingestBatch(batch, request.offset);
    this.next = batch.length ? batch.at(-1).update_id + 1 : 0;
    this.stamp = request.stamp;
    this.active = null;
  }
  recover() {
    this.next = 0;
    this.stamp = null;
    this.active = null;
  }
}
