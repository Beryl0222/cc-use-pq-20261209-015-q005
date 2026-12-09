import type { Terms } from "./catalog.js";
import type { NoticeRecord, SourceSpan } from "../ingress/envelope.js";

export const plainOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 同一关联池的规范键：两家成员标识符排序后以 + 连接。 */
export function poolKeyOf(members: readonly string[]): string {
  return [...members].sort(plainOrder).join("+");
}

export function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export interface LinkNoticeView {
  pool: string;
  id: string;
  /** 通知指定的共用限额生效时刻（演练日相对毫秒，左闭）。 */
  at: number;
  /** 规范顺序的两家成员。 */
  members: [string, string];
  /** 来件中声明的成员顺序，仅用于核对归属。 */
  declaredMembers: [string, string];
  limit: number;
  note: string;
  file: string;
  source: SourceSpan;
  state: "effective" | "conflicted" | "invalid";
  reason: string | null;
}

export interface PoolRegime {
  at: number;
  noticeId: string;
  limit: number;
  source: SourceSpan;
}

export interface PoolPlan {
  key: string;
  members: [string, string];
  /** 可执行的限额时段，按生效时刻升序；相同时刻的矛盾声明已被剔除。 */
  regimes: PoolRegime[];
  /** 该池收到的全部通知视图（含冲突/无效），按可核对顺序排列。 */
  notices: LinkNoticeView[];
  /** 存在相斥声明或身份冲突时为 true：不得自动让任一份声明生效。 */
  conflicted: boolean;
  reasons: string[];
  /**
   * 是否可作为回放限额依据。成员同时归属多个池（归属互斥）时置 false：
   * 引擎回退到各机构自身限额并阻断签发，不静默选择任意一份通知。
   */
  governing: boolean;
}

export interface ResolvedLinks {
  views: LinkNoticeView[];
  plans: PoolPlan[];
  blockers: string[];
  /** 成员 -> 其当前归属的关联池键（存在有效时段时）。 */
  dealerPool: Map<string, string>;
}

/**
 * 核对关联通知的生效时间与成员归属，并检出同一时段相互排斥的声明。
 * 词法/取值域错误已在入带时记为 operation 故障；这里只做跨记录的归属与冲突核对。
 */
export function resolveLinks(terms: Terms, records: NoticeRecord[]): ResolvedLinks {
  const dealers = new Map(terms.dealers.map(dealer => [dealer.id, dealer]));
  const views: LinkNoticeView[] = [];
  const groups = new Map<string, LinkNoticeView[]>();
  const blockers: string[] = [];

  for (const record of records) {
    const declared: [string, string] = [record.memberA, record.memberB];
    const members = canonicalPair(record.memberA, record.memberB);
    const pool = poolKeyOf(members);
    const base: LinkNoticeView = {
      pool,
      id: record.noticeId,
      at: record.at,
      members,
      declaredMembers: declared,
      limit: record.limit,
      note: record.note,
      file: record.source.file,
      source: record.source,
      state: "effective",
      reason: null,
    };
    if (!dealers.has(record.memberA) || !dealers.has(record.memberB)) {
      base.state = "invalid";
      base.reason = "link_member";
      blockers.push(pool + "/" + record.noticeId + ":link_member");
      views.push(base);
      continue;
    }
    views.push(base);
    const group = groups.get(pool) ?? [];
    group.push(base);
    groups.set(pool, group);
  }

  const plans: PoolPlan[] = [];

  for (const [key, group] of groups) {
    group.sort((a, b) => a.at - b.at
      || plainOrder(a.id, b.id)
      || plainOrder(a.file, b.file)
      || a.source.from - b.source.from);
    const conflicted = new Set<LinkNoticeView>();
    const reasons: string[] = [];

    // 同一生效时刻、同一成员对却给出不同合并限额：两份声明相斥。
    const byTime = new Map<number, LinkNoticeView[]>();
    for (const view of group) {
      const cluster = byTime.get(view.at) ?? [];
      cluster.push(view);
      byTime.set(view.at, cluster);
    }
    for (const [at, cluster] of byTime) {
      if (new Set(cluster.map(view => view.limit)).size > 1) {
        for (const view of cluster) {
          conflicted.add(view);
          if (!reasons.includes("link_time_conflict")) reasons.push("link_time_conflict");
          if (!view.reason) view.reason = "link_time_conflict";
          blockers.push(key + "/" + view.id + "@" + at + ":link_time_conflict");
        }
      }
    }

    // 同一通知编号携带不一致的生效内容：身份与内容不能互相印证。
    const byId = new Map<string, LinkNoticeView[]>();
    for (const view of group) {
      const cluster = byId.get(view.id) ?? [];
      cluster.push(view);
      byId.set(view.id, cluster);
    }
    for (const [id, cluster] of byId) {
      const signature = new Set(cluster.map(view => [view.at, view.limit, view.members.join("+")].join("|")));
      if (signature.size > 1) {
        for (const view of cluster) {
          conflicted.add(view);
          if (!reasons.includes("link_id_conflict")) reasons.push("link_id_conflict");
          if (!view.reason) view.reason = "link_id_conflict";
          blockers.push(key + "/" + id + ":link_id_conflict");
        }
      }
    }

    for (const view of conflicted) {
      view.state = "conflicted";
      view.reason = view.reason ?? "link_conflict";
    }

    const effective = group.filter(view => view.state === "effective");
    const regimes: PoolRegime[] = effective
      .map(view => ({ at: view.at, noticeId: view.id, limit: view.limit, source: view.source }))
      .sort((a, b) => a.at - b.at || plainOrder(a.noticeId, b.noticeId));
    // 同一时刻完全一致的重复声明只保留一个时段点（限额相同，效果相同）。
    const deduped: PoolRegime[] = [];
    for (const regime of regimes) {
      const last = deduped.at(-1);
      if (last && last.at === regime.at && last.limit === regime.limit) {
        continue;
      }
      deduped.push(regime);
    }

    const members: [string, string] = effective[0]?.members ?? group[0].members;
    plans.push({
      key, members, regimes: deduped, notices: group,
      conflicted: conflicted.size > 0, reasons, governing: true,
    });
  }

  plans.sort((a, b) => plainOrder(a.key, b.key));

  // 归属互斥核对：同一成员被两个存在有效时段的池同时声称时，两份归属都不能自动生效。
  const membership = new Map<string, Set<string>>();
  for (const plan of plans) {
    if (plan.regimes.length === 0) {
      continue;
    }
    for (const member of plan.members) {
      const keys = membership.get(member) ?? new Set<string>();
      keys.add(plan.key);
      membership.set(member, keys);
    }
  }
  const disabledKeys = new Set<string>();
  for (const [dealer, keys] of membership) {
    if (keys.size > 1) {
      blockers.push("link_membership:" + dealer);
      for (const key of keys) {
        disabledKeys.add(key);
      }
    }
  }
  for (const plan of plans) {
    if (!disabledKeys.has(plan.key)) {
      continue;
    }
    plan.governing = false;
    plan.conflicted = true;
    if (!plan.reasons.includes("link_membership")) {
      plan.reasons.push("link_membership");
    }
    for (const view of plan.notices) {
      view.state = "conflicted";
      if (!view.reason) {
        view.reason = "link_membership";
      }
    }
  }

  // 只有归属唯一且可执行的池才进入引擎限额映射；其余成员回退机构自身限额。
  const dealerPool = new Map<string, string>();
  for (const plan of plans) {
    if (!plan.governing || plan.regimes.length === 0) {
      continue;
    }
    for (const member of plan.members) {
      if (!dealerPool.has(member)) {
        dealerPool.set(member, plan.key);
      }
    }
  }

  return { views: views.sort((a, b) => plainOrder(a.pool, b.pool) || a.at - b.at
    || plainOrder(a.id, b.id)), plans, blockers, dealerPool };
}

export interface QuotaActorRef {
  dealer: string;
  bid: string;
  revision: number;
  units: number;
}

export interface ReuseLink {
  /** 额度被再次使用的时刻（准入发生的时刻）。 */
  at: number;
  /** 退回额度发生的时刻；与 at 相同即“同一时点使用已退回额度”。 */
  releaseAt: number;
  amount: number;
  sameTime: boolean;
  releasedBy: QuotaActorRef;
  usedBy: QuotaActorRef;
  releaseSource: SourceSpan;
  consumeSource: SourceSpan;
}

export type QuotaPhase = "switch" | "release" | "consume" | "wait" | "promote";

export interface QuotaEvent {
  seq: number;
  pool: string;
  /** 业务时刻：报价取其时刻，通知取生效时刻，promote 保留原报价时刻。 */
  at: number;
  phase: QuotaPhase;
  dealer: string | null;
  bidId?: string;
  revision?: number;
  /** 本事件的数量：释放/消耗/等待的绝对量（非带符号增量）。 */
  units: number;
  /** 事件入账后该池在册用量（等待事件不改变用量）。 */
  balanceAfter: number;
  limit: number;
  source?: SourceSpan;
  /** promote 时触发放行的退回操作原件。 */
  triggerSource?: SourceSpan;
  /** promote 对应的等待请求时刻。 */
  waitAt?: number;
  /** 本次消耗匹配到的退回额度来源。 */
  reuse: ReuseLink[];
}

export type WaitStatus = "waiting" | "promoted";

export interface WaitRecord {
  pool: string;
  /** 等待中的增加请求自身的报价时刻（等待依据的时间）。 */
  at: number;
  dealer: string;
  bidId: string;
  revision: number;
  /** 该报价请求的新总量（BID 字段数量）。 */
  requestedUnits: number;
  /** 相对当前在册版本的增加量。 */
  delta: number;
  source: SourceSpan;
  status: WaitStatus;
  parkedOrder: number;
  /** 若已放行，实际准入时刻。 */
  promotedAt: number | null;
  /** 触发放行的减量/撤回原件。 */
  triggerSource: SourceSpan | null;
  /** 对应 decisions 数组下标。 */
  decisionIndex: number;
}

export interface MemberUsage {
  dealer: string;
  /** 切换时刻、该池首个生效时点之前该成员的在册总量（跨所有期限）。 */
  beforeSwitch: number;
  /** 本轮回放结束时该成员的在册总量。 */
  used: number;
  /** used - beforeSwitch。 */
  delta: number;
  /** 切换后该成员明确减量/撤回释放的总量。 */
  released: number;
  /** 切换后该成员增加（含等待后放行）入账的总量。 */
  consumed: number;
}

export interface PoolView {
  key: string;
  members: string[];
  state: "effective" | "conflicted";
  /** 该池当前是否作为限额依据参与回放（归属重叠等情况下为 false）。 */
  governing: boolean;
  reasons: string[];
  noticeIds: string[];
  /** 首个生效时段时刻；无可用时段时为 null。 */
  effectiveAt: number | null;
  /** 当前（最晚）时段的合并限额；无可用时段时为 null。 */
  limit: number | null;
  regimes: PoolRegime[];
  /** 池内两家成员当前在册总量（覆盖所有期限）。 */
  used: number;
  /** limit - used；切换遗留超用或排队未满足时可为负。 */
  remaining: number | null;
  /** max(0, used-limit)。 */
  excess: number;
  memberUsage: MemberUsage[];
  events: QuotaEvent[];
  waits: WaitRecord[];
  /** 同一时点退回并被使用的额度归属链。 */
  sameTimeReuse: ReuseLink[];
}
