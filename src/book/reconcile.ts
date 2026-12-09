import { LIMIT_TIME, type Dealer, type Terms, type Tranche } from "./catalog.js";
import type { Envelope, NoticeRecord, Operation, SourceSpan } from "../ingress/envelope.js";
import {
  plainOrder,
  resolveLinks,
  type LinkNoticeView,
  type PoolPlan,
  type PoolView,
  type QuotaEvent,
  type QuotaActorRef,
  type ReuseLink,
  type ResolvedLinks,
  type WaitRecord,
} from "./pool.js";

export interface ActiveBid {
  dealer: string;
  id: string;
  tranche: string;
  revision: number;
  units: number;
  rate: number;
  at: number;
  source: SourceSpan;
}

export interface Decision {
  dealer: string;
  bidId: string;
  revision: number;
  action: Operation["type"];
  status: "applied" | "rejected" | "waiting";
  cause: string;
  source: SourceSpan;
  supersedes?: SourceSpan;
  /** 关联共用限额池标识；仅在受池约束的操作上出现。 */
  pool?: string;
  /** 等待时请求的报价总量。 */
  requestedUnits?: number;
  /** 等待依据及其最终放行情况（未放行时 promotedAt 为 null）。 */
  waited?: { at: number; reason: string; promotedAt: number | null; by: SourceSpan | null };
}

export interface BookEnvelope {
  file: string;
  dealer: string | null;
  envelope: string | null;
  digest: string;
  bytes: number;
  state: "accepted" | "duplicate" | "incomplete" | "unregistered" | "conflicted";
  records: number;
}

export interface Book {
  active: ActiveBid[];
  decisions: Decision[];
  envelopes: BookEnvelope[];
  blocked: boolean;
  /** 收到的全部关联通知及其核对状态。 */
  links: LinkNoticeView[];
  /** 每个关联池的限额、用量变化、流水与同一时点额度归属。 */
  pools: PoolView[];
  /** 全部增加用量等待依据（含已放行），按停放次序排列。 */
  waits: WaitRecord[];
  /** 跨池的限额流水（按入账顺序）。 */
  quotaLedger: QuotaEvent[];
  /** 通知核对产生的阻断原因。 */
  linkBlockers: string[];
}

interface Pending {
  dealer: Dealer;
  action: Operation;
}

function prepare(terms: Terms, envelopes: Envelope[]): {
  source: BookEnvelope[];
  pending: Pending[];
  linkRecords: NoticeRecord[];
} {
  const dealers = new Map(terms.dealers.map(value => [value.id, value]));
  const ids = new Set<string>();
  const source: BookEnvelope[] = [];
  const pending: Pending[] = [];
  const linkRecords: NoticeRecord[] = [];
  const groups = new Map<string, Envelope[]>();
  for (const file of envelopes.slice().sort((a, b) => plainOrder(a.file, b.file))) {
    if (ids.has(file.file)) {
      throw new Error("duplicate input file label: " + file.file);
    }
    ids.add(file.file);
    const record: BookEnvelope = {
      file: file.file,
      dealer: file.header?.dealer ?? null,
      envelope: file.header?.envelope ?? null,
      digest: file.digest,
      bytes: file.bytes,
      records: file.records.length,
      state: "incomplete",
    };
    source.push(record);
    if (!file.complete || !file.header) {
      continue;
    }
    const { tender, dealer, envelope } = file.header;
    if (tender !== terms.id || !dealers.has(dealer)) {
      record.state = "unregistered";
      continue;
    }
    const key = dealer + "/" + envelope;
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key, group);
  }
  const statuses = new Map(source.map(row => [row.file, row]));
  for (const group of groups.values()) {
    const primary = group[0]!;
    if (group.some(file => file.digest !== primary.digest)) {
      for (const file of group) {
        statuses.get(file.file)!.state = "conflicted";
      }
      continue;
    }
    statuses.get(primary.file)!.state = "accepted";
    for (const file of group.slice(1)) {
      statuses.get(file.file)!.state = "duplicate";
    }
    const dealer = dealers.get(primary.header!.dealer)!;
    for (const record of primary.records) {
      if (record.type === "link") {
        linkRecords.push(record);
      } else {
        pending.push({ dealer, action: record });
      }
    }
  }
  return { source, pending, linkRecords };
}

interface Position {
  revision: number;
  bid: ActiveBid | null;
  source: SourceSpan;
}

interface ReleaseLot {
  at: number;
  source: SourceSpan;
  ref: QuotaActorRef;
  remaining: number;
}

interface QueuedWait {
  record: WaitRecord;
  action: Operation;
  oldUnits: number;
}

interface PoolRuntime {
  plan: PoolPlan;
  used: number;
  cursor: number;
  switched: boolean;
  snapshot: Map<string, number>;
  released: Map<string, number>;
  consumed: Map<string, number>;
  lots: ReleaseLot[];
  events: QuotaEvent[];
  queue: QueuedWait[];
  reuse: ReuseLink[];
}

function anchorKey(item: Pending): string {
  return JSON.stringify([item.action.at, item.dealer.id, item.action.bidId, item.action.revision]);
}

function comparePending(a: Pending, b: Pending): number {
  return a.action.at - b.action.at
    || plainOrder(a.dealer.id, b.dealer.id)
    || plainOrder(a.action.bidId, b.action.bidId)
    || a.action.revision - b.action.revision
    || plainOrder(a.action.source.file, b.action.source.file)
    || a.action.source.from - b.action.source.from;
}

/**
 * 确定性回放引擎：
 * - 结构性校验（修订连续、机构/期限日历、档位区间）与旧版 Registry 完全一致；
 * - 未命中生效关联池时，用量仍按机构自身限额硬拒绝（dealer_limit），旧结果不变；
 * - 命中关联池后，减量/撤回始终入账并释放池额度；增量在池容量内直接入账，
 *   超出容量的增量只登记等待依据（status=waiting），待同一时点或之后的退回触发有序放行；
 * - 切换瞬间两家已用量超过合并限额时，此前已受理版本原样保留，绝不倒扣。
 */
class ReplayEngine {
  readonly decisions: Decision[] = [];
  readonly ledger: QuotaEvent[] = [];
  readonly waits: WaitRecord[] = [];
  private readonly positions = new Map<string, Position>();
  private readonly outstanding = new Map<string, number>();
  private readonly tranches: Map<string, Tranche>;
  private readonly runtimes = new Map<string, PoolRuntime>();
  private seq = 0;
  private parkedOrder = 0;

  constructor(private readonly terms: Terms, private readonly links: ResolvedLinks) {
    this.tranches = new Map(terms.tranches.map(tranche => [tranche.key, tranche]));
    for (const plan of links.plans) {
      this.runtimes.set(plan.key, {
        plan,
        used: 0,
        cursor: 0,
        switched: false,
        snapshot: new Map(),
        released: new Map(),
        consumed: new Map(),
        lots: [],
        events: [],
        queue: [],
        reuse: [],
      });
    }
  }

  active(): ActiveBid[] {
    return [...this.positions.values()].flatMap(value => value.bid ? [value.bid] : [])
      .sort((a, b) => plainOrder(a.tranche, b.tranche) || plainOrder(a.dealer, b.dealer)
        || plainOrder(a.id, b.id));
  }

  /** 推进时间线：跨过池的首个生效时点时冻结切换前用量，并登记 switch 流水。 */
  advanceTime(t: number): void {
    for (const rt of this.runtimes.values()) {
      while (rt.cursor < rt.plan.regimes.length && rt.plan.regimes[rt.cursor]!.at <= t) {
        const regime = rt.plan.regimes[rt.cursor]!;
        if (rt.cursor === 0) {
          const snapshot = new Map<string, number>();
          let used = 0;
          for (const member of rt.plan.members) {
            const value = this.outstanding.get(member) ?? 0;
            snapshot.set(member, value);
            used += value;
          }
          rt.snapshot = snapshot;
          rt.used = used;
          rt.switched = true;
        }
        this.pushEvent(rt, {
          at: regime.at, phase: "switch", dealer: null, units: rt.used,
          balanceAfter: rt.used, limit: regime.limit, source: regime.source,
        });
        rt.cursor++;
      }
    }
  }

  finishTimeline(): void {
    this.advanceTime(LIMIT_TIME);
  }

  private regimeAt(rt: PoolRuntime, t: number) {
    let current: PoolPlan["regimes"][number] | undefined;
    for (const regime of rt.plan.regimes) {
      if (regime.at <= t) {
        current = regime;
      } else {
        break;
      }
    }
    return current;
  }

  private pushEvent(rt: PoolRuntime, event: Omit<QuotaEvent, "seq" | "pool" | "reuse"> & {
    reuse?: ReuseLink[];
  }): QuotaEvent {
    const full: QuotaEvent = { seq: this.seq++, pool: rt.plan.key, reuse: event.reuse ?? [], ...event };
    rt.events.push(full);
    this.ledger.push(full);
    return full;
  }

  private structuralError(dealer: Dealer, action: Operation, before: Position | undefined): string | undefined {
    if (action.revision !== (before?.revision ?? 0) + 1) {
      return "revision";
    }
    if (action.at < dealer.validFrom || action.at >= dealer.validUntil) {
      return "dealer_time";
    }
    if (action.type === "drop" && !before?.bid) {
      return "no_active_bid";
    }
    const trancheKey = action.type === "bid" ? action.tranche : before!.bid!.tranche;
    const tranche = this.tranches.get(trancheKey);
    if (!tranche || !dealer.tranches.includes(trancheKey)) {
      return "tranche_access";
    }
    if (before?.bid && before.bid.tranche !== trancheKey) {
      return "tranche_changed";
    }
    if (action.at < tranche.opensAt || action.at >= tranche.closesAt) {
      return "tranche_time";
    }
    if (action.type === "bid") {
      if (action.rate < tranche.minRate || action.rate > tranche.maxRate) {
        return "required_rate";
      }
    }
    return undefined;
  }

  process(item: Pending, concurrent: boolean): Decision {
    const { dealer, action } = item;
    const key = dealer.id + "/" + action.bidId;
    const before = this.positions.get(key);
    const decision: Decision = {
      dealer: dealer.id,
      bidId: action.bidId,
      revision: action.revision,
      action: action.type,
      status: "rejected",
      cause: "",
      source: action.source,
    };
    this.decisions.push(decision);

    if (concurrent) {
      decision.cause = "concurrent_revision";
      return decision;
    }
    const structural = this.structuralError(dealer, action, before);
    if (structural) {
      decision.cause = structural;
      return decision;
    }

    this.advanceTime(action.at);
    const poolKey = this.links.dealerPool.get(dealer.id);
    const rt = poolKey ? this.runtimes.get(poolKey) : undefined;
    const regime = rt ? this.regimeAt(rt, action.at) : undefined;

    if (action.type === "drop") {
      const delta = this.commit(dealer, action, before, null);
      this.accountMovement(rt, dealer, action, delta, action.at);
      decision.status = "applied";
      decision.cause = "withdrawn";
      if (before) {
        decision.supersedes = before.source;
      }
      if (rt) {
        this.drain(rt, action.at, action.source);
      }
      return decision;
    }

    const oldUnits = before?.bid?.units ?? 0;
    const delta = action.units - oldUnits;
    if (delta <= 0) {
      const bid = this.toActive(dealer, action);
      const committed = this.commit(dealer, action, before, bid);
      this.accountMovement(rt, dealer, action, committed, action.at);
      decision.status = "applied";
      decision.cause = before?.bid ? "replaced" : "placed";
      if (before) {
        decision.supersedes = before.source;
      }
      if (rt && committed < 0) {
        this.drain(rt, action.at, action.source);
      }
      return decision;
    }

    // 增加用量：先按适用限额判断。
    if (!rt || !regime) {
      const total = (this.outstanding.get(dealer.id) ?? 0) + delta;
      if (total > dealer.limit) {
        decision.cause = "dealer_limit";
        return decision;
      }
    } else if (rt.used + delta > regime.limit) {
      const record: WaitRecord = {
        pool: rt.plan.key,
        at: action.at,
        dealer: dealer.id,
        bidId: action.bidId,
        revision: action.revision,
        requestedUnits: action.units,
        delta,
        source: action.source,
        status: "waiting",
        parkedOrder: this.parkedOrder++,
        promotedAt: null,
        triggerSource: null,
        decisionIndex: this.decisions.length - 1,
      };
      const queued: QueuedWait = { record, action, oldUnits };
      rt.queue.push(queued);
      this.waits.push(record);
      decision.status = "waiting";
      decision.cause = "shared_quota_wait";
      decision.pool = rt.plan.key;
      decision.requestedUnits = action.units;
      decision.waited = { at: action.at, reason: "shared_quota_wait", promotedAt: null, by: null };
      this.pushEvent(rt, {
        at: action.at, phase: "wait", dealer: dealer.id, bidId: action.bidId,
        revision: action.revision, units: delta, balanceAfter: rt.used,
        limit: regime.limit, source: action.source,
      });
      return decision;
    }

    const bid = this.toActive(dealer, action);
    const committed = this.commit(dealer, action, before, bid);
    this.accountMovement(rt, dealer, action, committed, action.at);
    decision.status = "applied";
    decision.cause = before?.bid ? "replaced" : "placed";
    if (before) {
      decision.supersedes = before.source;
    }
    return decision;
  }

  private toActive(dealer: Dealer, action: Extract<Operation, { type: "bid" }>): ActiveBid {
    return {
      dealer: dealer.id, id: action.bidId, tranche: action.tranche, units: action.units,
      rate: action.rate, at: action.at, revision: action.revision, source: action.source,
    };
  }

  private commit(
    dealer: Dealer, action: Operation, before: Position | undefined, bid: ActiveBid | null,
  ): number {
    const key = dealer.id + "/" + action.bidId;
    const oldUnits = before?.bid?.units ?? 0;
    const newUnits = bid?.units ?? 0;
    const delta = newUnits - oldUnits;
    this.outstanding.set(dealer.id, (this.outstanding.get(dealer.id) ?? 0) + delta);
    this.positions.set(key, { revision: action.revision, bid, source: action.source });
    return delta;
  }

  /** 把一次已提交的用量变化记入池流水，并为消耗匹配退回额度来源。 */
  private accountMovement(
    rt: PoolRuntime | undefined,
    dealer: Dealer,
    action: Operation,
    delta: number,
    eventAt: number,
    mode: "normal" | "promote" = "normal",
    wait?: WaitRecord,
    trigger?: SourceSpan,
  ): void {
    if (!rt || !rt.switched || delta === 0) {
      return;
    }
    rt.used += delta;
    const limit = this.regimeAt(rt, eventAt)?.limit ?? rt.plan.regimes.at(-1)?.limit ?? 0;
    if (delta < 0) {
      const freed = -delta;
      rt.released.set(dealer.id, (rt.released.get(dealer.id) ?? 0) + freed);
      const ref: QuotaActorRef = {
        dealer: dealer.id, bid: action.bidId, revision: action.revision, units: freed,
      };
      this.pushEvent(rt, {
        at: eventAt, phase: "release", dealer: dealer.id, bidId: action.bidId,
        revision: action.revision, units: freed, balanceAfter: rt.used, limit,
        source: action.source,
      });
      rt.lots.push({ at: eventAt, source: action.source, ref, remaining: freed });
      return;
    }
    rt.consumed.set(dealer.id, (rt.consumed.get(dealer.id) ?? 0) + delta);
    const ref: QuotaActorRef = {
      dealer: dealer.id, bid: action.bidId, revision: action.revision, units: delta,
    };
    const reuse = this.attributeReuse(rt, eventAt, delta, ref, action.source);
    this.pushEvent(rt, {
      at: eventAt, phase: mode === "promote" ? "promote" : "consume", dealer: dealer.id,
      bidId: action.bidId, revision: action.revision, units: delta, balanceAfter: rt.used,
      limit, source: action.source, triggerSource: trigger, waitAt: wait?.at, reuse,
    });
  }

  /** 优先匹配同一时点退回的额度，再按 FIFO 匹配更早的退回批次。 */
  private attributeReuse(
    rt: PoolRuntime, at: number, amount: number, usedBy: QuotaActorRef, consumeSource: SourceSpan,
  ): ReuseLink[] {
    const ordered = [
      ...rt.lots.filter(lot => lot.remaining > 0 && lot.at === at),
      ...rt.lots.filter(lot => lot.remaining > 0 && lot.at !== at),
    ];
    const links: ReuseLink[] = [];
    let need = amount;
    for (const lot of ordered) {
      if (need <= 0) {
        break;
      }
      const take = Math.min(need, lot.remaining);
      lot.remaining -= take;
      need -= take;
      const link: ReuseLink = {
        at, releaseAt: lot.at, amount: take, sameTime: lot.at === at,
        releasedBy: lot.ref, usedBy, releaseSource: lot.source, consumeSource,
      };
      links.push(link);
      rt.reuse.push(link);
    }
    return links;
  }

  /** 退回入账后按停放次序尝试放行等待增量；本次扫描中已放行的占用即时反映。 */
  private drain(rt: PoolRuntime, at: number, trigger: SourceSpan): void {
    const regime = this.regimeAt(rt, at);
    if (!regime) {
      return;
    }
    for (const queued of rt.queue) {
      const record = queued.record;
      if (record.status !== "waiting") {
        continue;
      }
      if (rt.used + record.delta > regime.limit) {
        continue;
      }
      const { action } = queued;
      const dealer = this.terms.dealers.find(value => value.id === record.dealer)!;
      const key = record.dealer + "/" + record.bidId;
      const before = this.positions.get(key);
      const bid = this.toActive(dealer, action as Extract<Operation, { type: "bid" }>);
      const committed = this.commit(dealer, action, before, bid);
      record.status = "promoted";
      record.promotedAt = at;
      record.triggerSource = trigger;
      this.accountMovement(rt, dealer, action, committed, at, "promote", record, trigger);
      const decision = this.decisions[record.decisionIndex]!;
      decision.status = "applied";
      decision.cause = before?.bid ? "replaced" : "placed";
      if (before) {
        decision.supersedes = before.source;
      }
      decision.waited = { at: record.at, reason: "shared_quota_wait", promotedAt: at, by: trigger };
    }
  }

  buildPools(): PoolView[] {
    const views: PoolView[] = [];
    for (const rt of this.runtimes.values()) {
      const { plan } = rt;
      const memberUsage = plan.members.map(dealerId => {
        const used = this.outstanding.get(dealerId) ?? 0;
        const beforeSwitch = rt.snapshot.get(dealerId) ?? used;
        return {
          dealer: dealerId,
          beforeSwitch,
          used,
          delta: used - beforeSwitch,
          released: rt.released.get(dealerId) ?? 0,
          consumed: rt.consumed.get(dealerId) ?? 0,
        };
      });
      const used = memberUsage.reduce((sum, row) => sum + row.used, 0);
      const currentLimit = plan.regimes.at(-1)?.limit ?? null;
      views.push({
        key: plan.key,
        members: [...plan.members],
        state: plan.conflicted ? "conflicted" : "effective",
        governing: plan.governing,
        reasons: [...plan.reasons],
        noticeIds: plan.notices.map(view => view.id),
        effectiveAt: plan.regimes[0]?.at ?? null,
        limit: currentLimit,
        regimes: plan.regimes.map(regime => ({ ...regime })),
        used,
        remaining: currentLimit === null ? null : currentLimit - used,
        excess: currentLimit === null ? 0 : Math.max(0, used - currentLimit),
        memberUsage,
        events: rt.events,
        waits: rt.queue.map(queued => queued.record),
        sameTimeReuse: rt.reuse.filter(link => link.sameTime),
      });
    }
    return views;
  }
}

export function reconcile(terms: Terms, files: Envelope[]): Book {
  const { source, pending, linkRecords } = prepare(terms, files);
  const links = resolveLinks(terms, linkRecords);
  const count = new Map<string, number>();
  for (const row of pending) {
    const anchor = anchorKey(row);
    count.set(anchor, (count.get(anchor) ?? 0) + 1);
  }
  pending.sort(comparePending);
  const engine = new ReplayEngine(terms, links);
  for (const item of pending) {
    engine.process(item, (count.get(anchorKey(item)) ?? 0) > 1);
  }
  engine.finishTimeline();
  const pools = engine.buildPools();
  const blocked = !source.some(item => item.state === "accepted")
    || source.some(item => item.state !== "accepted" && item.state !== "duplicate")
    || engine.decisions.some(item => item.cause === "concurrent_revision")
    || links.blockers.length > 0;
  return {
    active: engine.active(),
    decisions: engine.decisions,
    envelopes: source,
    blocked,
    links: links.views,
    pools,
    waits: engine.waits,
    quotaLedger: engine.ledger,
    linkBlockers: links.blockers,
  };
}
