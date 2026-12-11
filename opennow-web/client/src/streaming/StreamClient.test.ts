import { describe, expect, it } from "vitest";
import {
  encodeGamepadPacket,
  encodeInputPacket,
  formatSignalingFrameForDebug,
  iceCandidateSignalPayload,
} from "./StreamClient";

describe("WebRTC input wire packets", () => {
  it("encodes keyboard transitions with the verified event layout", () => {
    const packet = encodeInputPacket(3, [0x41, 3], 0x010203);
    const view = new DataView(packet.buffer);
    expect(packet).toHaveLength(18);
    expect(view.getUint32(0, true)).toBe(3);
    expect(view.getUint16(4, false)).toBe(0x41);
    expect(view.getUint16(6, false)).toBe(3);
    expect(view.getBigUint64(10, false)).toBe(0x010203n);
  });

  describe("WebRTC signaling wire diagnostics", () => {
    it("uses the native camelCase ICE candidate envelope", () => {
      const payload = iceCandidateSignalPayload({
        toJSON: () => ({
          candidate: "candidate:1 1 udp 2122260223 192.0.2.3 50000 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "local-ufrag",
        }),
      });

      expect(payload).toEqual({
        candidate: "candidate:1 1 udp 2122260223 192.0.2.3 50000 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "local-ufrag",
      });
    });

    it("logs signaling frame structure while redacting ICE addresses and SDP secrets", () => {
      const sdp = [
        "v=0",
        "a=ice-pwd:private-ice-password",
        "a=fingerprint:sha-256 AA:BB",
        "a=setup:actpass",
        "m=video 9 UDP/TLS/RTP/SAVPF 96",
        "a=rtpmap:96 H264/90000",
        "a=fmtp:96 profile-level-id=42e01f;packetization-mode=1",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=rtpmap:111 opus/48000/2",
        "a=fmtp:111 stereo=1;useinbandfec=1",
      ].join("\r\n");
      const raw = JSON.stringify({
        ackid: 2,
        peer_msg: {
          from: 9,
          to: 7,
          msg: JSON.stringify({ type: "offer", sdp }),
        },
      });

      const formatted = formatSignalingFrameForDebug(raw);

      expect(formatted).toContain('"type":"offer"');
      expect(formatted).toContain("H.264 profile-level-id=42e01f");
      expect(formatted).toContain("Opus=stereo,inband-fec");
      expect(formatted).not.toContain("private-ice-password");

      const candidateFrame = formatSignalingFrameForDebug(JSON.stringify({
        peer_msg: {
          msg: JSON.stringify({
            candidate: "candidate:1 1 udp 2122260223 192.0.2.3 50000 typ host",
            sdpMid: "0",
            usernameFragment: "local-ufrag",
          }),
        },
      }));
      expect(candidateFrame).toContain("[ICE candidate omitted: UDP/host");
      expect(candidateFrame).not.toContain("192.0.2.3");
      expect(candidateFrame).not.toContain("local-ufrag");
    });
  });

  it("serializes the complete 38-byte gamepad event", () => {
    const packet = encodeGamepadPacket(2, 0x1234, 15, 240, -1, 2, -3, 4, 0x102030405n);
    const view = new DataView(packet.buffer);
    expect(packet).toHaveLength(38);
    expect(view.getUint32(0, true)).toBe(12);
    expect(view.getUint16(4, true)).toBe(26);
    expect(view.getUint16(6, true)).toBe(2);
    expect(view.getUint16(8, true)).toBe(0x0101);
    expect(view.getUint16(12, true)).toBe(0x1234);
    expect(view.getUint16(14, true)).toBe(0xf00f);
    expect(view.getInt16(16, true)).toBe(-1);
    expect(view.getBigUint64(30, false)).toBe(0x102030405n);
  });

  it("uses the relative mouse payload size and signed big-endian deltas", () => {
    const packet = encodeInputPacket(7, [-123, 456], 17);
    const view = new DataView(packet.buffer);
    expect(packet).toHaveLength(22);
    expect(view.getUint32(0, true)).toBe(7);
    expect(view.getInt32(4, false)).toBe(-123);
    expect(view.getInt32(8, false)).toBe(456);
    expect(view.getUint16(12, false)).toBe(0);
    expect(view.getBigUint64(14, false)).toBe(17n);
  });
});
