// What scripts/lib/ceo-dashboard/view.js writes (BRO-9749). The page draws it and decides nothing.
export type Fmt = 'int' | 'dec' | 'usd' | 'usd2' | 'pct1' | 'pct0';
export type Tone = 'good' | 'bad' | 'warn' | 'flat';
export interface PillData { t: string; tone: Tone }
export type Cell = string | { v: string; s?: string; p?: PillData; b?: boolean };
export interface Series { n: string; d: (number | null)[]; tone: 'c1' | 'c2' | 'c3' | 'gray' }
export interface Spark { x: string[]; xn: string; d: (number | null)[]; from?: number }
export interface ChartData { kind: 'bar' | 'line' | 'stack'; x: string[]; xn: string; series: Series[]; fmt: Fmt; label: string; partialLast?: boolean; band?: [number, number] | null }
export type Block =
  | ({ type: 'chart' } & ChartData)
  | { type: 'kpi'; label: string; value: string; fmt: Fmt; series: Spark; pills: PillData[]; lines: string[]; band?: [number, number] | null }
  | { type: 'table'; head: string[]; rows: Cell[][]; min?: number }
  | { type: 'funnel'; steps: { label: string; now: string; was: string; width: number; text: [string, string]; pill: PillData | null; series: Spark; fmt: Fmt }[] }
  | { type: 'split'; items: { label: string; value: string; sub: string; rows: [string, string][] }[] }
  | { type: 'list'; tone: 'gold' | 'blue'; items: { id: string; title: string; text: string }[] }
  | { type: 'note'; text: string; pill?: PillData };
export interface CardData { id: string; title: string | null; sub: string | null; blocks: Block[]; wide?: boolean; stale?: string }
export interface Section { id: string; nav: string; title: string; sub: string; kpis?: CardData[]; cards: CardData[] }
export interface View { version: number; end: string; today: string; updated: string; sub: string; sections: Section[] }
