import { describe, it, expect } from 'vitest';
import { DEFAULT_CONFIG, parseConfig, serializeConfig } from '../src/model/config.js';
import { ModelError } from '../src/model/errors.js';

describe('config', () => {
  it('serializes the documented layout', () => {
    expect(serializeConfig(DEFAULT_CONFIG('Dream App'))).toBe(
      'name: Dream App\nbase_branch: main\ndefaults:\n  plan_first: true\n  review_rounds: 0\n  review_at: [changes]\n  auto_pickup: false\nmerge_strategy: squash\nboard_autocommit: true\nconfidence_threshold: 90\nauto_clarify: true\nplan_review:\n  rounds: 2\n  tasks: true\n  min_confidence: 90\nmodels:\n  per_task: true\n  default: null\n  max_tier: opus\nescalation:\n  on_error: true\n  after_changes_requested: 1\nverify:\n  enabled: true\n  commands: []\n  command_timeout_s: 900\nauto:\n  confirm_plans: true\n  confirm_unreviewed_plans: false\nplans:\n  structured: true\n',
    );
  });

  it('M12 (R12-8, R12-9): plan_review — a missing key means on (rounds 2, tasks on); 0 opts out; validated', () => {
    expect(parseConfig('name: A\n').plan_review).toEqual({ rounds: 2, tasks: true, min_confidence: 90 });
    expect(parseConfig('name: A\nplan_review:\n  rounds: 0\n').plan_review).toEqual({ rounds: 0, tasks: true, min_confidence: 90 });
    expect(parseConfig('name: A\nplan_review:\n  tasks: false\n').plan_review).toEqual({ rounds: 2, tasks: false, min_confidence: 90 });
    expect(() => parseConfig('plan_review:\n  rounds: 4\n')).toThrow(/plan_review.rounds/);
    expect(() => parseConfig('plan_review:\n  rounds: 1.5\n')).toThrow(/plan_review.rounds/);
    expect(() => parseConfig('plan_review:\n  tasks: yes please\n')).toThrow(/plan_review.tasks/);
    expect(() => parseConfig('plan_review: 3\n')).toThrow(/mapping/);
  });

  it('round-trips', () => {
    const cfg = DEFAULT_CONFIG('X');
    cfg.base_branch = 'develop';
    cfg.defaults.review_at = ['plan', 'changes'];
    cfg.defaults.review_rounds = 2;
    cfg.merge_strategy = 'rebase';
    const text = serializeConfig(cfg);
    expect(parseConfig(text)).toEqual(cfg);
    expect(serializeConfig(parseConfig(text))).toBe(text);
  });

  it('fills defaults and parses CRLF', () => {
    expect(parseConfig('name: A\r\nbase_branch: trunk\r\n')).toEqual({ ...DEFAULT_CONFIG('A'), base_branch: 'trunk' });
    expect(parseConfig('', undefined, 'folder')).toEqual(DEFAULT_CONFIG('folder'));
    expect(parseConfig('defaults:\n  auto_pickup: true\n', undefined, 'f').defaults).toEqual({
      ...DEFAULT_CONFIG('f').defaults,
      auto_pickup: true,
    });
  });

  it('rejects unknown merge_strategy and bad types', () => {
    expect(() => parseConfig('name: A\nmerge_strategy: octopus\n', 'board/config.yml')).toThrow(ModelError);
    expect(() => parseConfig('name: A\nmerge_strategy: octopus\n', 'board/config.yml')).toThrow(/board\/config\.yml.*merge_strategy/);
    expect(() => parseConfig('defaults:\n  review_rounds: -1\n')).toThrow(/review_rounds/);
    expect(() => parseConfig('defaults:\n  review_at: [later]\n')).toThrow(/review_at/);
    expect(() => parseConfig('board_autocommit: maybe\n')).toThrow(/board_autocommit/);
    expect(() => parseConfig('- a\n')).toThrow(ModelError);
    expect(() => parseConfig('a: [\n')).toThrow(ModelError);
  });
});
