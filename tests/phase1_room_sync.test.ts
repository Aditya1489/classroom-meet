import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  stripPeerSuffix,
  isSamePerson,
  trackSlotFor,
  diffRoster,
  controlDedupeKey,
  tokenExpiresWithin,
  isAuthRejection,
} from "../src/engine/roomSync";

const jwtWithExp = (exp?: number) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256" })}.${b64(exp === undefined ? { sub: "u" } : { sub: "u", exp })}.sig`;
};

describe("Phase 1 client room sync (pure logic)", () => {
  describe("identity", () => {
    it("removes only the per-tab suffix", () => {
      assert.equal(stripPeerSuffix("6b6ec787-8656-406a-a811-125fd4243d5d-ky4n9"), "6b6ec787-8656-406a-a811-125fd4243d5d");
      assert.equal(stripPeerSuffix("6b6ec787-8656-406a-a811-125fd4243d5d"), "6b6ec787-8656-406a-a811-125fd4243d5d");
      assert.equal(stripPeerSuffix(""), "");
      assert.equal(stripPeerSuffix(undefined), "");
    });

    it("treats two tabs of one user as the same person, and different users as different", () => {
      assert.equal(isSamePerson("user-a-tab01", "user-a-tab02"), true);
      assert.equal(isSamePerson("user-a-tab01", "user-b-tab01"), false);
      assert.equal(isSamePerson("", ""), false, "unknown ids are never 'the same person'");
    });
  });

  describe("which tile a track belongs to", () => {
    it("uses only what the server says the track is", () => {
      assert.equal(trackSlotFor("video", undefined), "video");
      assert.equal(trackSlotFor("audio", undefined), "audio");
      assert.equal(trackSlotFor("video", "screen"), "screen");
      assert.equal(trackSlotFor("audio", "screenAudio"), "screenAudio");
      assert.equal(trackSlotFor("audio", "screen-audio"), "screenAudio");
      assert.equal(trackSlotFor("video", undefined, "screen"), "screen", "any of the given hints may carry the source");
    });

    it("never calls a second camera a screen share", () => {
      assert.equal(trackSlotFor("video", "video"), "video");
      assert.equal(trackSlotFor("video", "camera"), "video");
    });
  });

  describe("diffRoster", () => {
    const me = "me-1-tabaa";
    const snapshot = {
      peers: [
        { id: me, name: "Me", role: "student" },
        { id: "me-1-tabbb", name: "Me (other tab)", role: "student" },
        { id: "tutor-1-tabcc", name: "Tutor", role: "tutor" },
        { id: "stu-2-tabdd", name: "Asha", role: "student" },
      ],
      producers: [
        { producerId: "p-tutor-video", peerId: "tutor-1-tabcc", kind: "video" as const },
        { producerId: "p-tutor-audio", peerId: "tutor-1-tabcc", kind: "audio" as const },
        { producerId: "p-mine-othertab", peerId: "me-1-tabbb", kind: "audio" as const },
      ],
    };

    it("adds missing people, never me or my other tabs", () => {
      const d = diffRoster({ myPeerId: me, participantIds: [], consumedProducerIds: [], snapshot });
      assert.deepEqual(d.upsertPeers.map((p) => p.id), ["tutor-1-tabcc", "stu-2-tabdd"]);
      assert.deepEqual(d.removePeerIds, []);
    });

    it("shows a person who is connected twice only once, by the newest live connection", () => {
      const twice = {
        peers: [
          { id: "tutor-1-old00", name: "Tutor", role: "tutor", connected: true },
          { id: "stu-2-tabdd", name: "Asha", role: "student", connected: true },
          { id: "tutor-1-new11", name: "Tutor", role: "tutor", connected: true },
        ],
        producers: [
          { producerId: "p-old-cam", peerId: "tutor-1-old00", kind: "video" as const },
          { producerId: "p-new-cam", peerId: "tutor-1-new11", kind: "video" as const },
        ],
      };
      const d = diffRoster({ myPeerId: me, participantIds: ["tutor-1-old00"], consumedProducerIds: [], snapshot: twice });
      assert.deepEqual(d.upsertPeers.map((p) => p.id).sort(), ["stu-2-tabdd", "tutor-1-new11"]);
      assert.deepEqual(d.removePeerIds, ["tutor-1-old00"]);
      assert.deepEqual(d.consume.map((p) => p.producerId), ["p-new-cam"]);

      const newestDropped = { ...twice, peers: twice.peers.map((p) => (p.id === "tutor-1-new11" ? { ...p, connected: false } : p)) };
      const d2 = diffRoster({ myPeerId: me, participantIds: [], consumedProducerIds: [], snapshot: newestDropped });
      assert.ok(d2.upsertPeers.some((p) => p.id === "tutor-1-old00"), "a live connection beats a dropped one");
    });

    it("removes people who are no longer in the room", () => {
      const d = diffRoster({
        myPeerId: me,
        participantIds: ["tutor-1-tabcc", "ghost-9-tabzz"],
        consumedProducerIds: [],
        snapshot,
      });
      assert.deepEqual(d.removePeerIds, ["ghost-9-tabzz"]);
    });

    it("asks only for streams not yet received, never its own or its other tab's (no echo of myself)", () => {
      const withMine = {
        ...snapshot,
        producers: [...snapshot.producers, { producerId: "p-my-own-camera", peerId: me, kind: "video" as const }],
      };
      const d = diffRoster({ myPeerId: me, participantIds: [], consumedProducerIds: ["p-tutor-video"], snapshot: withMine });
      assert.deepEqual(d.consume.map((p) => p.producerId), ["p-tutor-audio"]);
    });

    it("closes streams the server no longer lists", () => {
      const d = diffRoster({
        myPeerId: me,
        participantIds: ["tutor-1-tabcc"],
        consumedProducerIds: ["p-tutor-video", "p-stale-old-connection"],
        snapshot,
      });
      assert.deepEqual(d.closeProducerIds, ["p-stale-old-connection"]);
    });

    it("lists a person once even if the server sends the id twice", () => {
      const d = diffRoster({
        myPeerId: me,
        participantIds: [],
        consumedProducerIds: [],
        snapshot: { peers: [{ id: "x-1-tabaa", name: "X" }, { id: "x-1-tabaa", name: "X again" }], producers: [] },
      });
      assert.equal(d.upsertPeers.length, 1);
    });

    it("copes with a malformed snapshot without removing anyone", () => {
      const d = diffRoster({ myPeerId: me, participantIds: ["a-1-tabaa"], consumedProducerIds: ["p1"], snapshot: null as any });
      assert.deepEqual(d, { upsertPeers: [], removePeerIds: [], consume: [], closeProducerIds: [] });
    });
  });

  describe("control message de-duplication", () => {
    const t = 1_800_000_000_000;
    it("treats the same message arriving on two channels as one", () => {
      const m = { isControl: true, controlAction: "PEER_MUTE_STATE", userId: "u-1", isVideoMuted: false };
      assert.equal(controlDedupeKey(m, t), controlDedupeKey({ ...m }, t + 5));
    });

    it("does not drop a different message from the same person in the same moment", () => {
      const video = { isControl: true, controlAction: "PEER_MUTE_STATE", userId: "u-1", isVideoMuted: false };
      const audio = { isControl: true, controlAction: "PEER_MUTE_STATE", userId: "u-1", isAudioMuted: false };
      assert.notEqual(controlDedupeKey(video, t), controlDedupeKey(audio, t));
      const muted = { ...audio, isAudioMuted: true };
      assert.notEqual(controlDedupeKey(audio, t), controlDedupeKey(muted, t), "mute and unmute are different messages");
    });

    it("keeps an explicit correlation id as the key", () => {
      assert.equal(controlDedupeKey({ controlAction: "REQUEST_MIC", correlationId: "abc" }, t), "abc");
    });
  });

  describe("token freshness", () => {
    const now = 1_800_000_000_000;
    it("asks for a new token when the current one is expired or about to expire", () => {
      assert.equal(tokenExpiresWithin(jwtWithExp(now / 1000 - 5), now, 600_000), true);
      assert.equal(tokenExpiresWithin(jwtWithExp(now / 1000 + 60), now, 600_000), true);
    });
    it("keeps a token that is valid for long enough", () => {
      assert.equal(tokenExpiresWithin(jwtWithExp(now / 1000 + 3600), now, 600_000), false);
    });
    it("does not refresh when the expiry cannot be read", () => {
      assert.equal(tokenExpiresWithin(jwtWithExp(undefined), now, 600_000), false);
      assert.equal(tokenExpiresWithin("not-a-jwt", now, 600_000), false);
      assert.equal(tokenExpiresWithin("", now, 600_000), false);
    });
    it("recognises a rejected sign-in to the media server", () => {
      assert.equal(isAuthRejection("Authentication failed: Token expired"), true);
      assert.equal(isAuthRejection("Authentication failed: jwt expired"), true);
      assert.equal(isAuthRejection("websocket error"), false);
      assert.equal(isAuthRejection(undefined), false);
    });
  });
});
