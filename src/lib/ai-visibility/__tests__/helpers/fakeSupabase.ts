/**
 * Minimal in-memory stand-in for the supabase-js query builder, covering only
 * the calls AI Visibility's worker / dispatcher make. RPCs mirror the SQL
 * semantics of the migration (unique call key, atomic counters).
 */

type Row = Record<string, any>;
type Filter = (r: Row) => boolean;

export interface FakeDbOptions {
  monthCost?: number;
  rpcError?: string;
}

export class FakeDb {
  tables: Record<string, Row[]> = {
    ai_visibility_runs: [],
    ai_prompts: [],
    ai_brand_profiles: [],
    ai_answers: [],
    sites: [],
    profiles: [],
  };
  rpcCalls: Array<{ fn: string; args: any }> = [];
  monthCost = 0;
  private nextId = 1;

  constructor(opts: FakeDbOptions = {}) {
    this.monthCost = opts.monthCost ?? 0;
  }

  id(prefix = 'id'): string {
    return `${prefix}-${this.nextId++}`;
  }

  from(table: string) {
    return new Query(this, table);
  }

  async rpc(fn: string, args: any): Promise<{ data: any; error: any }> {
    this.rpcCalls.push({ fn, args });
    if (fn === 'aiv_user_month_cost') return { data: this.monthCost, error: null };
    if (fn === 'aiv_record_answer') return { data: this.recordAnswer(args.p_answer), error: null };
    if (fn === 'aiv_create_run') return { data: this.createRun(args), error: null };
    return { data: null, error: { message: `unknown rpc ${fn}` } };
  }

  private recordAnswer(a: Row) {
    const answers = this.tables.ai_answers;
    const dup = answers.find(
      (x) => x.run_id === a.run_id && x.prompt_id === a.prompt_id && x.provider === a.provider && x.sample_index === (a.sample_index ?? 0)
    );
    if (dup) return { inserted: false, completed_now: false };
    answers.push({ id: this.id('ans'), sample_index: 0, error: null, cost_usd: 0, ...a });
    const run = this.tables.ai_visibility_runs.find((r) => r.id === a.run_id);
    if (!run || !['queued', 'running'].includes(run.status)) return { inserted: true, completed_now: false };
    run.calls_done += 1;
    if (a.error) run.calls_failed += 1;
    run.cost_usd = Math.round((run.cost_usd + (a.cost_usd ?? 0)) * 1e6) / 1e6;
    run.status = run.calls_done >= run.calls_total ? 'completed' : 'running';
    return { inserted: true, completed_now: run.status === 'completed', calls_done: run.calls_done, calls_total: run.calls_total };
  }

  private createRun(args: any) {
    const exists = this.tables.ai_visibility_runs.find((r) => r.site_id === args.p_site_id && r.run_week === args.p_run_date);
    if (exists) return { status: 'exists' };
    const prompts = this.tables.ai_prompts.filter((p) => p.site_id === args.p_site_id && p.is_active);
    if (!prompts.length) return { status: 'no_prompts' };
    const run = {
      id: this.id('run'),
      site_id: args.p_site_id,
      run_week: args.p_run_date,
      source: args.p_trigger,
      status: 'queued',
      providers: args.p_providers,
      samples: args.p_samples,
      prompt_ids: prompts.map((p) => p.id),
      calls_total: prompts.length * args.p_providers.length * args.p_samples,
      calls_done: 0,
      calls_failed: 0,
      cost_usd: 0,
      is_demo: args.p_trigger === 'demo',
      created_at: new Date().toISOString(),
    };
    this.tables.ai_visibility_runs.push(run);
    return { status: 'created', run_id: run.id, prompt_ids: run.prompt_ids };
  }
}

class Query implements PromiseLike<{ data: any; error: any; count?: number }> {
  private filters: Filter[] = [];
  private op: 'select' | 'update' = 'select';
  private patch: Row = {};
  private cols = '*';
  private single: 'none' | 'maybe' = 'none';
  private limitN: number | null = null;

  constructor(private db: FakeDb, private table: string) {}

  select(cols = '*') {
    this.cols = cols;
    return this;
  }
  update(patch: Row) {
    this.op = 'update';
    this.patch = patch;
    return this;
  }
  eq(col: string, v: any) {
    this.filters.push((r) => r[col] === v);
    return this;
  }
  in(col: string, vs: any[]) {
    this.filters.push((r) => vs.includes(r[col]));
    return this;
  }
  lt(col: string, v: any) {
    this.filters.push((r) => r[col] < v);
    return this;
  }
  gt(col: string, v: any) {
    this.filters.push((r) => r[col] > v);
    return this;
  }
  gte(col: string, v: any) {
    this.filters.push((r) => r[col] >= v);
    return this;
  }
  is(col: string, v: any) {
    this.filters.push((r) => (r[col] ?? null) === v);
    return this;
  }
  order() {
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  maybeSingle<T = any>() {
    this.single = 'maybe';
    return this as unknown as PromiseLike<{ data: T | null; error: any }>;
  }

  private run() {
    const rows = this.db.tables[this.table] ?? [];
    let matched = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'update') {
      for (const r of matched) Object.assign(r, this.patch);
    }
    if (this.limitN !== null) matched = matched.slice(0, this.limitN);
    let out = matched.map((r) => ({ ...r }));
    if (this.cols.includes('sites!inner')) {
      out = out
        .map((r) => ({ ...r, sites: this.db.tables.sites.find((s) => s.id === r.site_id) ?? null }))
        .filter((r) => r.sites);
    }
    if (this.single === 'maybe') return { data: out[0] ?? null, error: null };
    return { data: out, error: null, count: out.length };
  }

  then<R1 = any, R2 = never>(
    onfulfilled?: ((v: { data: any; error: any; count?: number }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((e: any) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }
}
