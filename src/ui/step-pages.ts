import { isLeafStep, type Step } from '../types/step';

const PAGE_SIZE = 128;

type Row = {
  step: Step;
  parent?: Row;
  position: number;
  end: number;
  leaves: number;
};

export type StepPage = {
  roots: Step[];
  children: Map<Step, Step[]>;
  continues: Set<Step>;
  start: number;
  end: number;
  total: number;
};

/** Index the immutable script once. A page uses the original steps and their
 * branch positions. Only the visible parent-child links belong to the view. */
export class StepPages {
  private readonly rows: Row[] = [];
  private readonly byId = new Map<string, Row>();

  constructor(steps: readonly Step[] = []) {
    for (const step of steps) if (step) this.add(step);
  }

  private add(step: Step, parent?: Row): Row {
    const row: Row = { step, parent, position: this.rows.length, end: 0, leaves: 0 };
    this.rows.push(row);
    this.byId.set(step.id, row);
    if (isLeafStep(step)) row.leaves = 1;
    else for (const child of step.children ?? []) if (child) row.leaves += this.add(child, row).leaves;
    row.end = this.rows.length;
    return row;
  }

  get last(): number { return Math.max(0, Math.ceil(this.rows.length / PAGE_SIZE) - 1); }
  get(id: string): Step | undefined { return this.byId.get(id)?.step; }
  leafCount(id: string): number { return this.byId.get(id)?.leaves ?? 0; }
  pageOf(id: string): number | undefined {
    const row = this.byId.get(id);
    return row && Math.floor(row.position / PAGE_SIZE);
  }

  *ancestorsOf(id: string): Iterable<string> {
    for (let row = this.byId.get(id)?.parent; row; row = row.parent) yield row.step.id;
  }

  /** The recorder only appends top-level leaves or replaces the final input. */
  recordLeaf(step: Step): void {
    const row = this.byId.get(step.id);
    if (row) row.step = step;
    else this.add(step);
  }

  /** A contiguous preorder range can only need ancestors of its first row.
   * Build those links first so a large sibling list never needs to be scanned. */
  page(number: number): StepPage | undefined {
    if (!this.last) return;
    const start = number * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, this.rows.length);
    const roots: Step[] = [];
    const children = new Map<Step, Step[]>();
    const continues = new Set<Step>();
    function append({ step, parent, end: stop }: Row): void {
      if (!parent) roots.push(step);
      else {
        const siblings = children.get(parent.step);
        if (siblings) siblings.push(step);
        else children.set(parent.step, [step]);
      }
      if (stop > end) continues.add(step);
    }
    const ancestors: Row[] = [];
    for (let row = this.rows[start]?.parent; row; row = row.parent) ancestors.push(row);
    for (let i = ancestors.length - 1; i >= 0; i--) append(ancestors[i]);
    for (let i = start; i < end; i++) append(this.rows[i]);
    return { roots, children, continues, start, end, total: this.rows.length };
  }
}

export function pageControls(page: StepPage, turn: (number: number) => void): HTMLElement {
  const nav = document.createElement('nav');
  nav.setAttribute('data-step-pages', '');
  nav.setAttribute('aria-label', '浏览脚本步骤');
  const number = page.start / PAGE_SIZE;
  const last = Math.ceil(page.total / PAGE_SIZE) - 1;
  const button = (action: string, label: string, destination: number) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.dataset.action = 'steps-' + action;
    el.textContent = label;
    el.disabled = destination < 0 || destination > last || destination === number;
    el.addEventListener('click', () => turn(destination));
    nav.appendChild(el);
  };
  button('first', '首页', 0);
  button('prev', '上一页', number - 1);
  const range = document.createElement('span');
  range.setAttribute('aria-live', 'polite');
  range.textContent = `${page.start + 1}–${page.end} / ${page.total}`;
  nav.appendChild(range);
  button('next', '下一页', number + 1);
  button('last', '末页', last);
  return nav;
}
