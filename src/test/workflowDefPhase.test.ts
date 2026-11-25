// 131 + ADR-007：work_order 生命周期 phase 校验。
// 覆盖：内置默认映射、自定义状态必须声明 phase、doneStates 必须 closed、
// cancelled 不可复活、closed 不可回到活跃 phase、非 work_order 不受影响。
import { describe, it, expect } from 'vitest';

const { validateWorkflowDef } = await import('../engine/workflowDef.js');
const {
  DEFAULT_WORK_ORDER_DEF,
  RICH_WORK_ORDER_DEF,
  phaseForState,
} = await import('../engine/stateMachine.js');

function base(over: Record<string, unknown> = {}) {
  return {
    initial: 'draft',
    states: ['draft', 'assigned', 'processing', 'completed'],
    transitions: [
      { from: 'draft', to: 'assigned', event: 'assign' },
      { from: 'assigned', to: 'processing', event: 'start' },
      { from: 'processing', to: 'completed', event: 'complete' },
    ],
    config: { doneStates: ['completed'] },
    ...over,
  } as any;
}

describe('ADR-007 work_order lifecycle phase', () => {
  it('内置状态默认映射', () => {
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'draft')).toBe('created');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'claim_hall')).toBe('created');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'assigned')).toBe('assigned');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'arrived')).toBe('started');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'pending_review')).toBe('submitted');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'review_passed')).toBe('submitted');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'completed')).toBe('closed');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'evaluated')).toBe('closed');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'cancelled')).toBe('cancelled');
    expect(phaseForState(RICH_WORK_ORDER_DEF, 'ghost')).toBeNull();
  });

  it('默认/富流程均通过', () => {
    expect(() => validateWorkflowDef(DEFAULT_WORK_ORDER_DEF)).not.toThrow();
    expect(() => validateWorkflowDef(RICH_WORK_ORDER_DEF)).not.toThrow();
  });

  it('自定义状态未声明 phase → 422', () => {
    const def = base({
      states: ['draft', 'assigned', 'pending_recheck', 'completed'],
      transitions: [
        { from: 'draft', to: 'assigned', event: 'assign' },
        { from: 'assigned', to: 'pending_recheck', event: 'recheck' },
        { from: 'pending_recheck', to: 'completed', event: 'complete' },
      ],
    });
    expect(() => validateWorkflowDef(def)).toThrow(/未声明生命周期 phase/);
  });

  it('自定义状态声明 phase → 通过', () => {
    const def = base({
      states: ['draft', 'assigned', 'pending_recheck', 'completed'],
      transitions: [
        { from: 'draft', to: 'assigned', event: 'assign' },
        { from: 'assigned', to: 'pending_recheck', event: 'recheck' },
        { from: 'pending_recheck', to: 'completed', event: 'complete' },
      ],
      config: { doneStates: ['completed'], statePhases: { pending_recheck: 'submitted' } },
    });
    expect(() => validateWorkflowDef(def)).not.toThrow();
  });

  it('doneStates 必须是 closed phase', () => {
    const def = base({
      states: ['draft', 'assigned', 'done'],
      transitions: [
        { from: 'draft', to: 'assigned', event: 'assign' },
        { from: 'assigned', to: 'done', event: 'finish' },
      ],
      config: { doneStates: ['done'], statePhases: { done: 'started' } },
    });
    expect(() => validateWorkflowDef(def)).toThrow(/doneStates/);
  });

  it('cancelled 不允许有出向转移', () => {
    const def = base({
      states: ['draft', 'cancelled'],
      transitions: [
        { from: 'draft', to: 'cancelled', event: 'cancel' },
        { from: 'cancelled', to: 'draft', event: 'reopen' },
      ],
      config: { doneStates: [] },
    });
    expect(() => validateWorkflowDef(def)).toThrow(/cancelled phase/);
  });

  it('closed 不允许回到活跃 phase', () => {
    const def = base({
      states: ['draft', 'completed', 'processing'],
      transitions: [
        { from: 'draft', to: 'completed', event: 'complete' },
        { from: 'completed', to: 'processing', event: 'reopen' },
      ],
      config: { doneStates: ['completed'] },
    });
    expect(() => validateWorkflowDef(def)).toThrow(/closed phase/);
  });

  it('非 work_order 不受 phase 校验影响', () => {
    const transport = {
      initial: 'pending',
      states: ['pending', 'in_progress', 'done'],
      transitions: [
        { from: 'pending', to: 'in_progress', event: 'start' },
        { from: 'in_progress', to: 'done', event: 'finish' },
      ],
      config: {},
    };
    expect(() => validateWorkflowDef(transport as any, 'transport_task')).not.toThrow();
  });

  it('内置状态的 phase 不可被 statePhases 覆盖', () => {
    const overridden = {
      ...RICH_WORK_ORDER_DEF,
      config: {
        ...RICH_WORK_ORDER_DEF.config,
        statePhases: { ...(RICH_WORK_ORDER_DEF.config?.statePhases ?? {}), assigned: 'closed' },
      },
    };
    // 解析层固定走默认映射，避免直接 INSERT 的坏 def 影响运行期。
    expect(phaseForState(overridden as any, 'assigned')).toBe('assigned');
    // 保存层直接拒绝冲突覆盖。
    expect(() => validateWorkflowDef(overridden as any)).toThrow(/内置状态/);
  });

  it('statePhases 引用未声明状态 / 非法 phase → 422', () => {
    expect(() => validateWorkflowDef(base({ config: { doneStates: ['completed'], statePhases: { ghost: 'started' } } }))).toThrow(
      /未声明状态/,
    );
    expect(() =>
      validateWorkflowDef(base({ config: { doneStates: ['completed'], statePhases: { assigned: 'done' } } })),
    ).toThrow(/非法/);
  });
});
