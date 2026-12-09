import assert from "node:assert/strict";
import test from "node:test";
import { parseTerms } from "../src/book/catalog.js";
import { makeReview, issue, verify, stable } from "../src/receipt/release.js";
import { EnvelopeReader, pack } from "../src/ingress/envelope.js";
import { sha256 } from "../src/ingress/delimited.js";
import { bid, drop, link, feed, parse, terms } from "./fixtures.js";

const input = (label: string, dealer: string, rows: string[][], name = "Batch", chunks: number[] = [1]) =>
  parse(label, feed(label, dealer, rows, name), chunks);

const pairTerms = parseTerms({
  ...terms,
  dealers: [
    { id: "Amber", validFrom: 0, validUntil: 600, limit: 150, tranches: ["Short", "Long"] },
    { id: "Cedar", validFrom: 0, validUntil: 600, limit: 125, tranches: ["Short", "Long"] },
    { id: "Birch", validFrom: 5, validUntil: 450, limit: 100, tranches: ["Short"] },
  ],
});

// 切换时刻 T=200：Amber 120 + Cedar 80 = 200，合并限额 180，切换即超用 20。
// T 同一时点：Amber 新增 30（排序在前，先被停放）→ Cedar 撤回 c1 释放 80
// → 停放的 Amber 增量按次序放行并归属到同一时点退回的额度；Cedar 新增 60 仍等待。
function contentionFiles(chunks: number[] = [1]) {
  const notice = input("notice", "Amber", [link("Merge1", 200, "Amber", "Cedar", 180, "午间生效")], "Affil", chunks);
  const amber = input("amber", "Amber", [
    bid("a1", 1, "Short", 120, 50, 100),
    bid("aNew", 1, "Short", 30, 55, 200),
  ], "Batch", chunks);
  const cedar = input("cedar", "Cedar", [
    bid("c1", 1, "Short", 80, 60, 120),
    drop("c1", 2, 200),
    bid("c2", 1, "Short", 60, 61, 200),
  ], "Batch", chunks);
  return [notice, amber, cedar];
}

test("LINK notice is a byte-evidenced tape record stable across every read cut", () => {
  const bytes = feed("notice", "Amber", [link("Merge1", 200, "Amber", "Cedar", 180, "午间;合并")], "Affil", "\r\n");
  const whole = parse("notice", bytes, [bytes.length]);
  const cut = parse("notice", bytes, [1]);
  assert.equal(whole.complete, true);
  assert.deepEqual(whole.faults, []);
  assert.equal(whole.records.length, 1);
  const row = whole.records[0]!;
  assert.equal(row.type, "link");
  if (row.type !== "link") throw new Error("narrow");
  assert.deepEqual([row.noticeId, row.at, row.memberA, row.memberB, row.limit],
    ["Merge1", 200, "Amber", "Cedar", 180]);
  assert.equal(row.note, "午间;合并");
  assert.equal(row.source.sha256, sha256(bytes.subarray(row.source.from, row.source.to)));
  assert.deepEqual(cut.records, whole.records);
  // END 摘要覆盖 LINK 原始行：篡改限额会使页脚摘要失配。
  const tampered = Buffer.from(bytes.toString().replace(";180;", ";190;"));
  const bad = parse("notice", tampered, [1]);
  assert.equal(bad.complete, false);
  assert.ok(bad.faults.some(fault => fault.code === "body_digest"));
});

test("LINK accepts the documented seven columns, the six-column shorthand and the revision form", () => {
  const seven = parse("n7", pack({ version: 1, tender: "demo", dealer: "Amber", envelope: "E" },
    [["LINK", "N7", "200", "Amber", "Cedar", "180", "ok"]]));
  assert.equal(seven.records[0]?.type, "link");
  const six = parse("n6", pack({ version: 1, tender: "demo", dealer: "Amber", envelope: "E" },
    [["LINK", "N6", "200", "Amber", "Cedar", "180"]]));
  assert.equal(six.complete, true);
  assert.equal((six.records[0] as { note: string }).note, "");
  const eight = parse("n8", pack({ version: 1, tender: "demo", dealer: "Amber", envelope: "E" },
    [["LINK", "N8", "1", "200", "Amber", "Cedar", "180", "rev-form"]]));
  assert.equal(eight.complete, true);
  assert.equal((eight.records[0] as { at: number }).at, 200);
  for (const tag of ["LINK", "NOTICE", "AFF", "AFFIL", "AFFILIATION", "ASSOC", "ASSOCIATION", "MERGE", "POOL"]) {
    const alias = parse(tag, pack({ version: 1, tender: "demo", dealer: "Amber", envelope: "E" },
      [[tag, "NA", "200", "Amber", "Cedar", "180", ""]]));
    assert.equal(alias.complete, true, tag);
    assert.equal(alias.records[0]?.type, "link", tag);
  }
});

test("switch keeps earlier acceptances valid and accounts the shared pool with wait and reuse", () => {
  const view = makeReview(pairTerms, contentionFiles());
  assert.equal(view.ready, true);
  assert.equal(view.book.blocked, false);
  // 此前已受理的两笔报价原样保留，切换超用也不倒扣。
  const a1 = view.book.active.find(row => row.id === "a1")!;
  const c1Was = view.book.decisions.find(d => d.bidId === "c1" && d.revision === 1)!;
  assert.deepEqual([a1.dealer, a1.units, a1.revision], ["Amber", 120, 1]);
  assert.equal(c1Was.status, "applied");
  assert.equal(c1Was.cause, "placed");
  // 决策次序与最终处置。
  assert.deepEqual(view.book.decisions.map(d => [d.bidId, d.revision, d.status, d.cause]), [
    ["a1", 1, "applied", "placed"],
    ["c1", 1, "applied", "placed"],
    ["aNew", 1, "applied", "placed"],
    ["c1", 2, "applied", "withdrawn"],
    ["c2", 1, "waiting", "shared_quota_wait"],
  ]);
  const promoted = view.book.decisions.find(d => d.bidId === "aNew")!;
  assert.equal(promoted.waited?.promotedAt, 200);
  assert.ok(promoted.waited?.by?.file === "cedar");

  const pool = view.book.pools[0]!;
  assert.equal(pool.key, "Amber+Cedar");
  assert.equal(pool.state, "effective");
  assert.equal(pool.effectiveAt, 200);
  assert.equal(pool.limit, 180);
  assert.deepEqual([pool.used, pool.remaining, pool.excess], [150, 30, 0]);
  assert.deepEqual(pool.memberUsage, [
    { dealer: "Amber", beforeSwitch: 120, used: 150, delta: 30, released: 0, consumed: 30 },
    { dealer: "Cedar", beforeSwitch: 80, used: 0, delta: -80, released: 80, consumed: 0 },
  ]);
  // 等待依据一条放行、一条仍在等待。
  assert.deepEqual(pool.waits.map(w => [w.bidId, w.delta, w.status, w.promotedAt]), [
    ["aNew", 30, "promoted", 200],
    ["c2", 60, "waiting", null],
  ]);
  assert.equal(view.book.waits.length, 2);
  const reuse = pool.sameTimeReuse;
  assert.equal(reuse.length, 1);
  assert.deepEqual([reuse[0]!.at, reuse[0]!.releaseAt, reuse[0]!.amount, reuse[0]!.sameTime],
    [200, 200, 30, true]);
  assert.deepEqual([reuse[0]!.releasedBy.dealer, reuse[0]!.releasedBy.bid, reuse[0]!.releasedBy.revision],
    ["Cedar", "c1", 2]);
  assert.deepEqual([reuse[0]!.usedBy.dealer, reuse[0]!.usedBy.bid, reuse[0]!.usedBy.revision],
    ["Amber", "aNew", 1]);
  // 流水顺序：switch -> wait(aNew) -> release(c1) -> promote(aNew) -> wait(c2)。
  assert.deepEqual(pool.events.map(e => [e.phase, e.dealer, e.bidId, e.units, e.balanceAfter]), [
    ["switch", null, undefined, 200, 200],
    ["wait", "Amber", "aNew", 30, 200],
    ["release", "Cedar", "c1", 80, 120],
    ["promote", "Amber", "aNew", 30, 150],
    ["wait", "Cedar", "c2", 60, 150],
  ]);
  // 结算侧也以共用限额为准。
  const amberRow = view.settlement.dealers.find(d => d.dealer === "Amber")!;
  assert.equal(amberRow.quota.scope, "pool");
  assert.equal(amberRow.quota.pool, "Amber+Cedar");
  assert.equal(amberRow.headroom, 30);
  const receipt = issue(view);
  assert.deepEqual(verify(view, receipt), { valid: true, differences: [] });
});

test("read order and chunk width cannot change the accepted result", () => {
  const files = contentionFiles([1]);
  const forward = makeReview(pairTerms, files);
  const reversed = makeReview(pairTerms, [...files].reverse());
  const shuffled = makeReview(pairTerms, [files[2]!, files[0]!, files[1]!]);
  assert.equal(stable(reversed), stable(forward));
  assert.equal(stable(shuffled), stable(forward));
  const wide = makeReview(pairTerms, contentionFiles([4096]));
  assert.equal(stable(wide), stable(forward));
  const mixed = makeReview(pairTerms, [
    input("notice", "Amber", [link("Merge1", 200, "Amber", "Cedar", 180, "午间生效")], "Affil", [3]),
    input("amber", "Amber", [
      bid("a1", 1, "Short", 120, 50, 100), bid("aNew", 1, "Short", 30, 55, 200),
    ], "Batch", [1, 7, 13]),
    input("cedar", "Cedar", [
      bid("c1", 1, "Short", 80, 60, 120), drop("c1", 2, 200), bid("c2", 1, "Short", 60, 61, 200),
    ], "Batch", [2, 5]),
  ]);
  assert.equal(stable(mixed), stable(forward));
});

test("switch overage without enough reductions is reported as excess and never claws back", () => {
  const view = makeReview(pairTerms, [
    input("notice", "Amber", [link("L", 200, "Amber", "Cedar", 150)], "Affil"),
    input("amber", "Amber", [bid("a", 1, "Short", 120, 50, 100)]),
    input("cedar", "Cedar", [bid("c", 1, "Long", 80, 70, 120)]),
  ]);
  assert.equal(view.ready, true);
  const pool = view.book.pools[0]!;
  assert.deepEqual([pool.used, pool.limit, pool.remaining, pool.excess], [200, 150, -50, 50]);
  assert.equal(view.book.active.length, 2);
  assert.equal(issue(view).pools[0]!.excess, 50);
});

test("explicit decrement revisions free quota even before the pool returns to the limit", () => {
  // 200 > 180；Cedar 把 c1 从 80 减量到 70（只释放 10，池仍超用 10），
  // 减量修订必须受理；随后 Amber +5 仍装不进（190+5>180）而等待。
  const view = makeReview(pairTerms, [
    input("notice", "Amber", [link("L", 200, "Amber", "Cedar", 180)], "Affil"),
    input("amber", "Amber", [bid("a", 1, "Short", 120, 50, 100), bid("g", 1, "Short", 5, 51, 200)]),
    input("cedar", "Cedar", [
      bid("c1", 1, "Short", 80, 60, 120),
      bid("c1", 2, "Short", 70, 60, 200),
    ]),
  ]);
  const decisions = view.book.decisions;
  // 同一时刻按机构排序：Amber 的增量 g 先处理并停放，Cedar 的减量修订随后入账并触发重试，
  // 但池仍超用 10，g 的 +5 依旧装不进，保持等待。
  assert.deepEqual(decisions.map(d => d.cause),
    ["placed", "placed", "shared_quota_wait", "replaced"]);
  const c1 = view.book.active.find(b => b.id === "c1")!;
  assert.equal(c1.units, 70);
  const pool = view.book.pools[0]!;
  assert.deepEqual([pool.used, pool.excess, pool.remaining], [190, 10, -10]);
  assert.equal(pool.memberUsage[1]!.released, 10);
  assert.equal(view.book.waits[0]!.status, "waiting");
});

test("shares in every tenor of the same member count into the shared quota", () => {
  const view = makeReview(pairTerms, [
    input("notice", "Amber", [link("L", 200, "Amber", "Cedar", 200)], "Affil"),
    input("amber", "Amber", [
      bid("as", 1, "Short", 100, 50, 100),
      bid("al", 1, "Long", 40, 80, 110),
    ]),
    input("cedar", "Cedar", [
      bid("cs", 1, "Short", 50, 60, 120),
      bid("cl", 1, "Long", 20, 90, 130),
      drop("cl", 2, 200),
    ]),
  ]);
  const pool = view.book.pools[0]!;
  // 切换前跨期限合计 100+40+50+20=210；T 撤回 Cedar Long 20 后为 190。
  assert.equal(pool.memberUsage[0]!.beforeSwitch, 140);
  assert.equal(pool.memberUsage[1]!.beforeSwitch, 70);
  assert.deepEqual([pool.used, pool.remaining], [190, 10]);
  const release = pool.events.find(e => e.phase === "release")!;
  assert.deepEqual([release.dealer, release.bidId, release.units], ["Cedar", "cl", 20]);
  // 多期限分配与结算仍按各自期限独立进行。
  assert.deepEqual(view.tranches.map(t => [t.tranche, t.awards]), [["Long", 40], ["Short", 100]]);
});

test("two mutually exclusive same-time declarations never take effect and block issuance", () => {
  const files = [
    input("n1", "Amber", [link("L1", 200, "Amber", "Cedar", 180)], "N1"),
    input("n2", "Cedar", [link("L2", 200, "Amber", "Cedar", 220)], "N2"),
    input("a", "Amber", [bid("a1", 1, "Short", 120, 50, 100)]),
    input("c", "Cedar", [bid("c1", 1, "Short", 80, 60, 120)]),
  ];
  const conflict = makeReview(pairTerms, files);
  assert.equal(conflict.ready, false);
  assert.equal(conflict.book.blocked, true);
  assert.ok(conflict.book.linkBlockers.some(code => code.includes("link_time_conflict")));
  assert.deepEqual(conflict.book.links.map(l => [l.id, l.state, l.reason]), [
    ["L1", "conflicted", "link_time_conflict"],
    ["L2", "conflicted", "link_time_conflict"],
  ]);
  const pool = conflict.book.pools[0]!;
  assert.equal(pool.state, "conflicted");
  assert.equal(pool.limit, null);
  assert.equal(pool.regimes.length, 0);
  const standalone = makeReview(pairTerms, [files[2]!, files[3]!]);
  assert.deepEqual(conflict.book.active, standalone.book.active);
  assert.throws(() => issue(conflict), /conflicting/);
});

test("contradictory declarations inside one envelope are also quarantined", () => {
  const one = input("n", "Amber", [
    link("L1", 200, "Amber", "Cedar", 180),
    link("L2", 200, "Amber", "Cedar", 220),
  ], "Affil");
  const view = makeReview(pairTerms, [one]);
  assert.equal(view.ready, false);
  assert.equal(view.book.pools[0]!.state, "conflicted");
  assert.equal(view.book.links.every(l => l.state === "conflicted"), true);
});

test("a half-read notice keeps its envelope incomplete and activates no pool", () => {
  const bytes = feed("notice", "Amber", [link("L1", 200, "Amber", "Cedar", 180)], "Affil");
  const cutAt = bytes.indexOf(Buffer.from("END;")) + 2;
  const half = parse("notice", bytes.subarray(0, cutAt), [1]);
  assert.equal(half.complete, false);
  assert.ok(half.faults.some(f => f.code === "unfinished_line" || f.code === "missing_end"));
  const view = makeReview(pairTerms, [
    half,
    input("amber", "Amber", [bid("a", 1, "Short", 10, 50, 100)]),
  ]);
  assert.equal(view.ready, false);
  assert.deepEqual(view.book.links, []);
  assert.deepEqual(view.book.pools, []);
  assert.equal(view.book.envelopes.find(row => row.file === "notice")!.state, "incomplete");
  assert.throws(() => issue(view), /incomplete/);
});

test("a notice naming an unregistered member is rejected as unverifiable and blocks release", () => {
  const view = makeReview(pairTerms, [
    input("notice", "Amber", [link("L1", 200, "Amber", "Tamarack", 180)], "Affil"),
  ]);
  assert.equal(view.ready, false);
  assert.equal(view.book.links[0]!.state, "invalid");
  assert.equal(view.book.links[0]!.reason, "link_member");
  assert.ok(view.book.linkBlockers.some(code => code.includes("link_member")));
  assert.throws(() => issue(view), /incomplete/);
});

test("identical repeated notices are recorded once as a regime and do not double the limit", () => {
  const bytes = feed("notice", "Amber", [link("L1", 200, "Amber", "Cedar", 180)], "Affil");
  const f1 = parse("n1", bytes);
  const f2 = parse("n2", bytes, [1]);
  const view = makeReview(pairTerms, [f2, f1, input("a", "Amber", [bid("a", 1, "Short", 10, 50, 100)])]);
  // 同一 dealer/envelope 封套编号 + 完全一致字节 → 一份 accepted 一份 duplicate；
  // source 按标签排序为 a、n1、n2。
  assert.deepEqual(view.book.envelopes.map(e => e.state), ["accepted", "accepted", "duplicate"]);
  const pool = view.book.pools[0]!;
  assert.equal(pool.limit, 180);
  assert.equal(pool.regimes.length, 1);
  assert.equal(view.ready, true);
});

test("receipt binds the pool reconciliation and verification catches ledger tampering", () => {
  const view = makeReview(pairTerms, contentionFiles());
  const receipt = issue(view);
  assert.ok(Array.isArray(receipt.pools) && receipt.pools.length === 1);
  const forged = structuredClone(receipt);
  const tamperedPool = forged.pools[0]!;
  tamperedPool.remaining = (tamperedPool.remaining ?? 0) + 1;
  forged.sha256 = "0".repeat(64);
  const result = verify(view, forged);
  assert.equal(result.valid, false);
  assert.ok(result.differences.includes("sha256"));
  assert.ok(result.differences.includes("pools"));
});

test("the link engine stays equivalent to the legacy dealer-limit path without notices", () => {
  const legacy = makeReview(terms, [
    input("a", "Amber", [
      bid("a", 1, "Short", 95, 49, 50),
      bid("b", 1, "Long", 48, 55, 70),
      bid("a", 2, "Short", 103, 49, 90),
      bid("a", 2, "Long", 90, 49, 100),
      bid("a", 2, "Short", 90, 50, 110),
    ]),
  ]);
  assert.deepEqual(legacy.book.decisions.map(d => d.cause),
    ["placed", "placed", "dealer_limit", "tranche_changed", "replaced"]);
  assert.deepEqual(legacy.book.pools, []);
  assert.deepEqual(legacy.book.links, []);
  assert.deepEqual(legacy.book.waits, []);
  assert.equal(legacy.settlement.dealers.find(d => d.dealer === "Amber")!.quota.scope, "dealer");
  assert.equal(legacy.settlement.dealers.find(d => d.dealer === "Amber")!.headroom, 12);
});

test("a member claimed by two overlapping pools fails closed instead of choosing one", () => {
  const view = makeReview(pairTerms, [
    input("n1", "Amber", [link("L1", 200, "Amber", "Cedar", 180)], "P1"),
    input("n2", "Amber", [link("L2", 200, "Amber", "Birch", 120)], "P2"),
    input("a", "Amber", [bid("a", 1, "Short", 100, 50, 100)]),
    input("c", "Cedar", [bid("c", 1, "Short", 80, 60, 120)]),
    input("b", "Birch", [bid("b", 1, "Short", 10, 50, 30)]),
  ]);
  assert.equal(view.ready, false);
  assert.ok(view.book.linkBlockers.some(code => code.includes("link_membership:Amber")));
  assert.deepEqual(view.book.pools.map(p => [p.key, p.state, p.governing]), [
    ["Amber+Birch", "conflicted", false],
    ["Amber+Cedar", "conflicted", false],
  ]);
  // 归属不可核对时回退各机构自身限额：三笔此前/当时报价均按个人限额受理。
  assert.deepEqual(view.book.active.map(b => [b.dealer, b.units]).sort(),
    [["Amber", 100], ["Birch", 10], ["Cedar", 80]]);
  assert.throws(() => issue(view), /conflicting/);
});

test("EnvelopeReader exposes LINK records through the same closure contract", () => {
  const reader = new EnvelopeReader("link-only");
  reader.push(pack({ version: 1, tender: "demo", dealer: "Amber", envelope: "E" },
    [link("L", 0, "Amber", "Cedar", 10)]));
  const envelope = reader.finish();
  assert.equal(envelope.complete, true);
  assert.equal(envelope.records[0]?.type, "link");
  assert.equal(reader.finish(), envelope);
});
