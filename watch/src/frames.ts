// Incremental gRPC length-prefixed frame reader: 1 byte compressed flag, 4 bytes big-endian length, then the message.
// Messages come out as soon as their last byte arrives, so arrival times can be stamped per message.
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Uint8Array[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: Uint8Array[] = [];
    while (this.buf.length >= 5) {
      if (this.buf[0] !== 0) throw new Error('compressed gRPC frame: not supported');
      const n = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + n) break;
      out.push(new Uint8Array(this.buf.subarray(5, 5 + n)));
      this.buf = this.buf.subarray(5 + n);
    }
    return out;
  }
}
