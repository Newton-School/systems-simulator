import { z } from 'zod'
import type {
  FaultSpec,
  GlobalConfig,
  InvariantCheck,
  TopologyJSON,
  WorkloadProfile
} from '../core/types'
import type { SimulationOutput } from './output'
import {
  BuilderPolicySchema,
  definitionEntriesFromTopology,
  describeBuilderPolicy,
  evaluateBuilderPolicy,
  isBuilderPolicyRestrictive,
  resolveBuilderPolicy,
  type BuilderPolicy
} from './builderPolicy'
import {
  evaluateSuite,
  mergeTopologyWithOverrides,
  type EvaluationBatch,
  type PreparedCase
} from './evaluate'
import {
  EXECUTION_CHECK_ID,
  EXECUTION_SKIPPED_DETAIL,
  gradeQuestionBatch,
  inferRubricCheckKind,
  isInvariantMetric,
  resolveTopologyMetric,
  RUBRIC_VERSION,
  type CaseExecutionStatus,
  type CheckResult,
  type CheckResultKind,
  type CheckStatus,
  type GradedCaseResult,
  type GradedEvaluationBatch,
  type Rubric,
  type RubricCheck,
  type RubricResult
} from './rubric'
import {
  evaluateStructuralRules,
  STRUCTURAL_RULES_VERSION,
  type StructuralCheckResult,
  type StructuralEvaluation,
  type StructuralRule
} from './structural'
import {
  evaluateSemanticCriteria,
  type SemanticContext,
  type SemanticEvaluation
} from './semanticCriteria'
import {
  buildJustificationContext,
  gradeJustification,
  type JustificationAnswer,
  type JustificationResult
} from './justification'
import { evaluateBudget, type BudgetEvaluation } from './budget'
import {
  componentTypePlainName,
  expandComponentTypeFamilies,
  genericComponentTypeOf
} from '../catalog/componentFamilies'
import {
  EXPERIMENT_VERDICT_CHECK_ID,
  QuestionCaseExperimentSchema,
  QuestionExperimentCaseResultSchema,
  applyExperimentCaseGrades,
  describeCaseExperiment,
  gradeExperimentCase,
  prepareExperimentCase,
  type PreparedExperimentCase,
  type QuestionCaseExperiment,
  type QuestionExperimentCaseResult
} from './questionExperiment'
import { SIMULATION_VERDICT_VERSION, type SimulationVerdict } from './verdict'
import {
  BudgetSchema,
  JustifyPromptSchema,
  SemanticCriterionSchema,
  WorkloadCategorySchema,
  QuestionDomainSchema,
  type Budget,
  type JustifyPrompt,
  type SemanticCriterion,
  type WorkloadCategory,
  type QuestionDomain
} from './gradingCriteria'
import { buildReplayDigest, type ReplayDigest } from './replay'
import { hostSafeToken, stableSerialize } from './stableHash'
import { topologyCost } from './cost'
import {
  ClassroomSettingsSchema,
  questionAllowsAbstraction,
  type Abstraction,
  type ClassroomSettings
} from '../classroom/types'
import {
  classroomRunConditions,
  compileClassroomQuestion,
  compileClassroomTopology,
  evaluateClassroomFeedback,
  type ClassroomFeedbackResult,
  type ClassroomIssue
} from '../classroom/compileClassroom'
import {
  evaluateClassroomMisconceptions,
  type ClassroomMisconceptionResult
} from '../classroom/misconceptions'
import { classroomFailureDetail } from '../classroom/checkDetails'
import { classroomReadiness } from '../classroom/readiness'
import {
  ComponentNodeSchema,
  EdgeDefinitionSchema,
  FaultSpecSchema,
  GlobalConfigSchema,
  InvariantCheckSchema,
  TopologyJSONSchema,
  WorkloadProfileSchema
} from '../validation/validator'

/**
 * Gap-4 question-platform schemas (frozen decisions):
 *  1. These types live engine-side and are renderer-free — they depend only on
 *     engine/core/types + the grading modules. Django imports them via the CLI.
 *  2. `gradeAttempt` is pure and takes an injected `runTopology`, mirroring
 *     `evaluateSuite`, so it stays testable without spinning the real engine.
 *  3. `scaffold.topology` and `AttemptState.topology` are canonical engine
 *     TopologyJSON. The app bridges to/from canvas via the anti-corruption layer
 *     (topologyCanvasAdapter to open, useTopologySerializer to autosave/grade).
 *  4. A question's suite cases carry CONDITION overrides only (global/workload/
 *     faults) and NO per-case topology — the topology under test is the student's
 *     submission, which `gradeAttempt` injects as the base for every case.
 *  5. A QuestionPackage is self-contained (portable unit handed to the iframe).
 */

export const QUESTION_PACKAGE_VERSION = '1.0' as const
export const ATTEMPT_STATE_VERSION = '1.0' as const

export type QuestionType =
  | 'fix'
  | 'build-budget'
  | 'optimize'
  | 'open-build'
  | 'scaling'
  | 'ha-chaos'
  | 'tradeoff'

/**
 * How the learner enters the problem. This is intentionally orthogonal to
 * `QuestionType`: `type` describes the grading archetype, while `entryFormat`
 * describes the starting surface and authoring presentation.
 */
export type QuestionEntryFormat =
  | 'blank-canvas'
  | 'requirements-first'
  | 'partial-scaffold'
  | 'broken-scaffold'
  | 'baseline-optimize'
  | 'locked-lab'

export interface NFRTarget {
  metric: 'latency_p99' | 'latency_p50' | 'availability' | 'error_rate' | 'throughput'
  operator: '<' | '<=' | '>' | '>='
  value: number
  unit: 'ms' | 'percent' | 'req_per_sec' | 'nines'
  description: string
}

export interface ScaleParameters {
  dau?: number
  peakRps?: number
  /** Read-to-write ratio, e.g. 90 means 90% reads. */
  readWriteRatio?: number
  storageGb?: number
  retentionDays?: number
  growthRatePercent?: number
}

export interface QuestionPrompt {
  /** Human-readable problem statement (markdown). */
  text: string
  functionalRequirements: string[]
  nonFunctionalRequirements: NFRTarget[]
  scale: ScaleParameters
  additionalContext?: string
}

export interface QuestionScaffold {
  type: 'empty' | 'partial' | 'complete'
  /** Starting engine topology (omitted for empty scaffolds). */
  topology?: TopologyJSON
  lockedNodeIds?: string[]
  lockedEdgeIds?: string[]
  /** For 'optimize': the baseline verdict the student must beat. */
  baselineVerdict?: SimulationVerdict
}

export interface QuestionConstraints {
  allowedNodeTypes?: string[]
  forbiddenNodeTypes?: string[]
  /** Node inspector fields supplied by the question or component defaults. They
   * remain visible as context but learners cannot edit them in student modes. */
  questionOwnedConfigPaths?: string[]
  maxNodeCount?: number
  maxBudget?: number
  maxTotalWorkers?: number
  canModifyScaffold: boolean
  canRemoveScaffoldNodes: boolean
}

/**
 * One grading condition. It carries only overrides — never a topology — because
 * the topology under test is the student's submission (see decision 4).
 */
export interface QuestionSuiteCase {
  id: string
  description?: string
  global?: Partial<GlobalConfig>
  workload?: Partial<WorkloadProfile>
  faults?: FaultSpec[]
  /**
   * Grading invariants injected into the candidate topology for this case.
   * Students never author invariants, so headroom/SLO rules the question wants
   * enforced (e.g. `perNode.maxUtilization <= 0.8`) are declared here and checked
   * via an `invariant`-kind rubric check against `invariantViolations.count`.
   */
  invariants?: InvariantCheck[]
  /**
   * Run a chaos experiment (preset, or a composed list) on the learner's design
   * instead of a plain run. The case is graded by the experiment verdict alone
   * (see questionExperiment.ts); omit for an ordinary case.
   */
  experiment?: QuestionCaseExperiment
}

export interface QuestionSuite {
  name: string
  cases: QuestionSuiteCase[]
  /** Whether the student may see the grading scenarios (false = hidden contest suite). */
  visibleToStudent: boolean
  /** Optional representative case the student CAN dry-run against. */
  dryRunCase?: QuestionSuiteCase
}

export interface QuestionPackage {
  version: typeof QUESTION_PACKAGE_VERSION
  id: string
  title: string
  description?: string
  difficulty: 'beginner' | 'intermediate' | 'advanced' | 'expert'
  tags?: string[]
  estimatedTimeMinutes?: number
  type: QuestionType
  /**
   * Optional product-facing presentation style. Omit for legacy questions; the
   * platform can infer a stable default from `type`, scaffold shape, and tags.
   */
  entryFormat?: QuestionEntryFormat
  prompt: QuestionPrompt
  scaffold: QuestionScaffold
  constraints: QuestionConstraints
  /**
   * Per-question gating of the Service builder and Custom Node builder
   * (custom-node-and-service-definition-spec §15). Omit for today's behaviour:
   * both builders on, nothing restricted.
   */
  builderPolicy?: BuilderPolicy
  structuralRules?: StructuralRule[]
  /** Extended anti-gaming grading axes (typed contracts; graded in a later phase). */
  semanticCriteria?: SemanticCriterion[]
  justify?: JustifyPrompt[]
  budget?: Budget
  /** The dominant workload character ("the workload is [X]"). */
  workloadCategory?: WorkloadCategory
  /**
   * The bottleneck *domain(s)* the question teaches (compute / storage / network /
   * resilience / correctness / cost). Distinct from `type` and `workloadCategory`;
   * the platform switches palette / edge-lock / grading emphasis off these. A single
   * question may span several (e.g. news-feed = compute + storage).
   * Optional for back-compat; V1 uses `compute` | `storage` only.
   */
  domains?: QuestionDomain[]
  /**
   * The specific concept(s) this question *teaches* — the lesson-level tag, finer-grained
   * than `domains` (e.g. `async-decoupling`, `store-fit`, `read-cache`). Kebab-case slugs.
   * A composed question lists several (url-shortener = `read-cache` + `store-fit`).
   * Free-form (concepts grow per lesson), so not a controlled enum.
   */
  concepts?: string[]
  suite: QuestionSuite
  rubric: Rubric
  /**
   * How this question behaves in concept-first modes (classroom-mode-environment.md):
   * the numbers the problem states, lecture labels, targets, controlled choices,
   * guided knobs, and plain-language checks. Optional means Architect-only unless
   * the readiness audit can prove the package is safe at the requested abstraction.
   */
  classroom?: ClassroomSettings
  author?: string
  createdAt?: string
}

export type AttemptStatus = 'DRAFT' | 'AUTOSAVED' | 'SUBMITTED' | 'GRADING' | 'GRADED' | 'LOCKED'

export interface AttemptState {
  version: typeof ATTEMPT_STATE_VERSION
  attemptId: string
  questionId: string
  /** The student's current engine topology (autosaved). */
  topology: TopologyJSON
  status: AttemptStatus
  startedAt: string
  lastSavedAt: string
  submittedAt?: string
  testRunCount: number
  /** Pre-run prediction answers; completion-only teaching evidence, never scored. */
  predictions?: Record<string, number | string>
  lastDryRun?: {
    timestamp: string
    grade: AttemptGrade
  }
  grade?: {
    gradedAt: string
    result: AttemptGrade
  }
}

/** One flat pass/fail row for the Game Playground host — the collapsed boolean contract. */
export interface HostTest {
  id: string
  name: string
  passed: boolean
  detail?: string
}

export interface HostContract {
  tests: HostTest[]
  totalTests: number
  passedTests: number
  allPassed: boolean
}

export type ConstraintCheckId =
  | 'allowed-node-types'
  | 'forbidden-node-types'
  | 'max-node-count'
  | 'max-budget'
  | 'max-total-workers'
  | 'builder-policy'

export interface ConstraintCheck {
  id: ConstraintCheckId
  description: string
  passed: boolean
  detail?: string
}

export interface ConstraintEvaluation {
  checks: ConstraintCheck[]
  passed: boolean
}

export type BaselineMetricId = NFRTarget['metric']

export interface BaselineMetricComparison {
  metric: BaselineMetricId
  label: string
  direction: 'lower' | 'higher'
  baseline: number
  current: number
  delta: number
  deltaPct: number | null
  improved: boolean
  nonRegressed: boolean
}

export interface BaselineComparisonEvaluation {
  caseId: string
  metrics: BaselineMetricComparison[]
  passed: boolean
  detail: string
}

export interface AttemptGrade {
  /** Structural rules that can short-circuit grading before simulation. */
  structural: StructuralEvaluation
  /** Question-level constraint evaluation (absent when none authored). */
  constraints?: ConstraintEvaluation
  /** Semantic criteria — the topology-meaning axis (absent when none authored). */
  semantic?: SemanticEvaluation
  /** Graph-consistent justification results (absent when no justify prompts). */
  justification?: JustificationResult[]
  /** Budget/cost evaluation — the anti-kitchen-sink axis (absent when no budget authored). */
  budget?: BudgetEvaluation
  /** Optimize-style compare against an authored baseline verdict (absent when none authored). */
  baselineComparison?: BaselineComparisonEvaluation
  /** Chaos-experiment cases' verdicts and checks (absent when no case has an experiment). */
  experiments?: QuestionExperimentCaseResult[]
  /** Present when the attempt was graded in Classroom mode. */
  classroom?: ClassroomGradeInfo
  /** The full graded batch (rich data — stays inside the simulator). */
  graded: GradedEvaluationBatch
  /** The collapsed boolean contract sent across the iframe seam to the host. */
  contract: HostContract
}

export interface ClassroomGradeInfo {
  abstraction: 'classroom' | 'guided'
  /** Feedback-only checks: shown to the student, never part of the score or host contract. */
  feedback: ClassroomFeedbackResult[]
  /** Components Classroom mode couldn't model; any issue fails the structural gate. */
  issues: ClassroomIssue[]
  /** Teaching feedback matches, priority ordered; the learner UI presents the first. */
  misconceptions: ClassroomMisconceptionResult[]
}

export interface GradeAttemptOptions {
  /** The abstraction the attempt was launched at. Default 'architect' (today's grading). */
  abstraction?: Abstraction
}

export type QuestionTestStatus = 'pending' | 'passed' | 'failed'

export interface QuestionTestRow {
  id: string
  name: string
  scope: string
  status: QuestionTestStatus
  detail?: string
}

export interface AttemptCheckRow {
  id: string
  name: string
  scope: string
  kind: 'topology' | 'simulation' | 'invariant' | 'execution'
  status: CheckStatus
  passed: boolean
  pointsEarned: number
  pointsPossible: number
  detail?: string
}

export function structuralTestId(structuralId: string): string {
  return `topology.structural.${hostSafeToken(structuralId)}`
}

export function topologyRubricTestId(checkId: string): string {
  return `topology.rubric.${hostSafeToken(checkId)}`
}

export function semanticTestId(criterionId: string): string {
  return `topology.semantic.${hostSafeToken(criterionId)}`
}

export function justifyTestId(promptId: string): string {
  return `topology.justify.${hostSafeToken(promptId)}`
}

export function budgetTestId(): string {
  return 'topology.budget'
}

export function constraintTestId(constraintId: ConstraintCheckId): string {
  return `topology.constraint.${hostSafeToken(constraintId)}`
}

export function baselineComparisonTestId(): string {
  return 'topology.baseline-comparison'
}

/** Scale + NFR numbers a question defines, for justification number-citation. */
function collectScaleNumbers(pkg: QuestionPackage): number[] {
  const numbers: number[] = []
  for (const value of Object.values(pkg.prompt.scale)) {
    if (typeof value === 'number') {
      numbers.push(value)
    }
  }
  for (const nfr of pkg.prompt.nonFunctionalRequirements) {
    numbers.push(nfr.value)
  }
  return numbers
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function formatUsdPerHour(value: number): string {
  return `$${value.toFixed(4)}/hr`
}

function hasConstraintChecks(
  constraints: QuestionConstraints,
  builderPolicy?: BuilderPolicy
): boolean {
  return (
    isBuilderPolicyRestrictive(builderPolicy) ||
    (constraints.allowedNodeTypes?.length ?? 0) > 0 ||
    (constraints.forbiddenNodeTypes?.length ?? 0) > 0 ||
    constraints.maxNodeCount !== undefined ||
    constraints.maxBudget !== undefined ||
    constraints.maxTotalWorkers !== undefined
  )
}

/** Learner-facing name of the builder-policy constraint row. */
export function builderPolicyCheckName(builderPolicy: BuilderPolicy | undefined): string {
  return `Follow the question's builder policy (${describeBuilderPolicy(builderPolicy)})`
}

/** Scaffold node ids: the author's nodes, exempt from the learner builder policy. */
export function scaffoldNodeIdsForPackage(pkg: Pick<QuestionPackage, 'scaffold'>): string[] {
  return pkg.scaffold.topology?.nodes.map((node) => node.id) ?? []
}

function evaluateQuestionConstraints(
  constraints: QuestionConstraints,
  topology: TopologyJSON,
  builderPolicy?: BuilderPolicy,
  exemptNodeIds: readonly string[] = []
): ConstraintEvaluation | undefined {
  if (!hasConstraintChecks(constraints, builderPolicy)) {
    return undefined
  }

  const checks: ConstraintCheck[] = []

  if ((constraints.allowedNodeTypes?.length ?? 0) > 0) {
    // Family-aware: allowing a generic type (load-balancer) also allows its subtypes.
    const allowed = expandComponentTypeFamilies(constraints.allowedNodeTypes!)
    const found = Array.from(
      new Set(topology.nodes.map((node) => node.type).filter((type) => !allowed.has(type)))
    )
      .sort()
      .map((type) => {
        // A family relative of an allowed specific type (generic LB placed, L7 allowed).
        const family = genericComponentTypeOf(type) ?? type
        const relative = constraints.allowedNodeTypes!.find(
          (entry) => genericComponentTypeOf(entry) === family
        )
        return relative
          ? `${type} (this question needs ${componentTypePlainName(relative)}: ${relative})`
          : type
      })
    checks.push({
      id: 'allowed-node-types',
      description: `Use only allowed component types (${constraints.allowedNodeTypes!.join(', ')})`,
      passed: found.length === 0,
      ...(found.length > 0
        ? { detail: `Found disallowed component types: ${found.join(', ')}.` }
        : {})
    })
  }

  if ((constraints.forbiddenNodeTypes?.length ?? 0) > 0) {
    // Family-aware: forbidding a generic type (load-balancer) also forbids its subtypes.
    const named = new Set<string>(constraints.forbiddenNodeTypes)
    const forbidden = expandComponentTypeFamilies(named)
    const found = Array.from(
      new Set(topology.nodes.map((node) => node.type).filter((type) => forbidden.has(type)))
    )
      .sort()
      .map((type) =>
        named.has(type) ? type : `${type} (a ${genericComponentTypeOf(type) ?? type} subtype)`
      )
    checks.push({
      id: 'forbidden-node-types',
      description: `Avoid forbidden component types (${constraints.forbiddenNodeTypes!.join(', ')})`,
      passed: found.length === 0,
      ...(found.length > 0
        ? { detail: `Found forbidden component types: ${found.join(', ')}.` }
        : {})
    })
  }

  if (constraints.maxNodeCount !== undefined) {
    const actual = topology.nodes.length
    checks.push({
      id: 'max-node-count',
      description: `Keep node count within ${constraints.maxNodeCount}`,
      passed: actual <= constraints.maxNodeCount,
      ...(actual > constraints.maxNodeCount
        ? { detail: `Node count ${actual} exceeds cap ${constraints.maxNodeCount}.` }
        : {})
    })
  }

  if (constraints.maxBudget !== undefined) {
    const cost = topologyCost(topology)
    checks.push({
      id: 'max-budget',
      description: `Keep provisioned spend within ${formatUsdPerHour(constraints.maxBudget)}`,
      passed: cost.totalPerHour <= constraints.maxBudget && !cost.hasUnpricedNodes,
      ...(cost.hasUnpricedNodes
        ? {
            detail: `Cannot validate the spend cap: current priced spend is ${formatUsdPerHour(
              cost.totalPerHour
            )}, but some provisioned nodes are unpriced.`
          }
        : !Number.isFinite(cost.totalPerHour) || cost.totalPerHour > constraints.maxBudget
          ? {
              detail: `Current spend ${formatUsdPerHour(cost.totalPerHour)} exceeds cap ${formatUsdPerHour(
                constraints.maxBudget
              )}.`
            }
          : {})
    })
  }

  if (constraints.maxTotalWorkers !== undefined) {
    const actual = resolveTopologyMetric(topology, 'topology.totalWorkers') ?? 0
    checks.push({
      id: 'max-total-workers',
      description: `Keep derived total workers within ${constraints.maxTotalWorkers}`,
      passed: actual <= constraints.maxTotalWorkers,
      ...(actual > constraints.maxTotalWorkers
        ? { detail: `Derived total workers ${actual} exceeds cap ${constraints.maxTotalWorkers}.` }
        : {})
    })
  }

  if (isBuilderPolicyRestrictive(builderPolicy)) {
    // Policy findings are about *how* a node was created (its definition), so
    // they sit beside - never replace - the componentType-based checks above.
    const violations = evaluateBuilderPolicy(
      resolveBuilderPolicy(builderPolicy),
      definitionEntriesFromTopology(topology, exemptNodeIds)
    )
    checks.push({
      id: 'builder-policy',
      description: builderPolicyCheckName(builderPolicy),
      passed: violations.length === 0,
      ...(violations.length > 0
        ? {
            detail: violations
              .map((violation) => `${violation.message} Fix: ${violation.fix}`)
              .join(' ')
          }
        : {})
    })
  }

  return {
    checks,
    passed: checks.every((check) => check.passed)
  }
}

type RequestDistributionEntry = WorkloadProfile['requestDistribution'][number]

function classifyRequestKind(type: string): 'read' | 'write' | null {
  const normalized = type.trim().toLowerCase()
  if (
    /^(read|get|head|fetch|lookup|query|scan|list|search|cache-read|export-read)$/.test(normalized)
  ) {
    return 'read'
  }
  if (
    /^(write|post|put|patch|delete|set|create|update|insert|upsert|append|publish)$/.test(
      normalized
    )
  ) {
    return 'write'
  }
  return null
}

function cloneRequestDistributionEntry(
  entry: RequestDistributionEntry,
  type: string,
  weight: number
): RequestDistributionEntry {
  return {
    ...entry,
    type,
    weight,
    ...(entry.metadata ? { metadata: structuredClone(entry.metadata) } : {})
  }
}

function deriveReadWriteDistribution(
  baseDistribution: readonly RequestDistributionEntry[] | undefined,
  readWriteRatio: number
): RequestDistributionEntry[] {
  const fallback: RequestDistributionEntry = { type: 'default', weight: 1, sizeBytes: 1024 }
  const entries = baseDistribution && baseDistribution.length > 0 ? baseDistribution : [fallback]
  const readEntry =
    entries.find((entry) => classifyRequestKind(entry.type) === 'read') ??
    entries.find((entry) => /^get$/i.test(entry.type)) ??
    entries[0] ??
    fallback
  const writeEntry =
    entries.find((entry) => classifyRequestKind(entry.type) === 'write') ??
    entries.find((entry) => /^(post|put|patch|delete)$/i.test(entry.type)) ??
    entries[1] ??
    entries[0] ??
    fallback
  const normalizedReadWeight = Math.max(0, Math.min(1, readWriteRatio / 100))

  return [
    cloneRequestDistributionEntry(readEntry, 'read', normalizedReadWeight),
    cloneRequestDistributionEntry(writeEntry, 'write', 1 - normalizedReadWeight)
  ]
}

function deriveQuestionScaleWorkload(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  caseWorkload: Partial<WorkloadProfile> | undefined
): Partial<WorkloadProfile> | undefined {
  const derived: Partial<WorkloadProfile> = {}
  const promptScale = pkg.prompt.scale

  if (typeof promptScale.peakRps === 'number' && caseWorkload?.baseRps === undefined) {
    derived.baseRps = promptScale.peakRps
  }

  if (
    typeof promptScale.readWriteRatio === 'number' &&
    caseWorkload?.requestDistribution === undefined
  ) {
    derived.requestDistribution = deriveReadWriteDistribution(
      studentTopology.workload?.requestDistribution,
      promptScale.readWriteRatio
    )
  }

  if (Object.keys(derived).length === 0) {
    return caseWorkload
  }

  return {
    ...derived,
    ...(caseWorkload ?? {})
  }
}

const BASELINE_METRIC_FALLBACKS: readonly BaselineMetricId[] = [
  'latency_p99',
  'throughput',
  'error_rate'
]

function baselineMetricIdsForPackage(pkg: QuestionPackage): BaselineMetricId[] {
  const fromPrompt = Array.from(
    new Set(pkg.prompt.nonFunctionalRequirements.map((nfr) => nfr.metric))
  )
  if (fromPrompt.length > 0) {
    return fromPrompt
  }

  const fromRubric = new Set<BaselineMetricId>()
  for (const check of pkg.rubric.checks) {
    if (check.metric === 'summary.latency.p99') {
      fromRubric.add('latency_p99')
    } else if (check.metric === 'summary.latency.p50') {
      fromRubric.add('latency_p50')
    } else if (check.metric === 'summary.throughput') {
      fromRubric.add('throughput')
    } else if (check.metric === 'summary.errorRate') {
      fromRubric.add('error_rate')
    }
  }

  return fromRubric.size > 0 ? Array.from(fromRubric) : [...BASELINE_METRIC_FALLBACKS]
}

function baselineMetricLabel(metric: BaselineMetricId): string {
  switch (metric) {
    case 'latency_p99':
      return 'p99 latency'
    case 'latency_p50':
      return 'p50 latency'
    case 'throughput':
      return 'throughput'
    case 'error_rate':
      return 'error rate'
    case 'availability':
      return 'availability'
  }
}

function baselineMetricDirection(metric: BaselineMetricId): 'lower' | 'higher' {
  switch (metric) {
    case 'latency_p99':
    case 'latency_p50':
    case 'error_rate':
      return 'lower'
    case 'throughput':
    case 'availability':
      return 'higher'
  }
}

function baselineMetricValue(verdict: SimulationVerdict, metric: BaselineMetricId): number | null {
  switch (metric) {
    case 'latency_p99':
      return verdict.summary.latency.p99
    case 'latency_p50':
      return verdict.summary.latency.p50
    case 'throughput':
      return verdict.summary.throughput
    case 'error_rate':
      return verdict.summary.errorRate
    case 'availability':
      return 1 - verdict.summary.errorRate
  }
}

function formatBaselineMetric(metric: BaselineMetricId, value: number): string {
  switch (metric) {
    case 'latency_p99':
    case 'latency_p50':
      return `${Math.round(value * 10) / 10} ms`
    case 'throughput':
      return `${Math.round(value * 10) / 10} req/s`
    case 'error_rate':
    case 'availability':
      return formatPercent(value)
  }
}

function evaluateBaselineComparison(
  pkg: QuestionPackage,
  verdict: SimulationVerdict,
  caseId: string
): BaselineComparisonEvaluation | undefined {
  const baseline = pkg.scaffold.baselineVerdict
  if (!baseline) {
    return undefined
  }

  const epsilon = 1e-9
  const metrics = baselineMetricIdsForPackage(pkg)
    .map((metric): BaselineMetricComparison | null => {
      const baselineValue = baselineMetricValue(baseline, metric)
      const currentValue = baselineMetricValue(verdict, metric)
      if (baselineValue === null || currentValue === null) {
        return null
      }

      const direction = baselineMetricDirection(metric)
      const delta = currentValue - baselineValue
      const improved =
        direction === 'lower'
          ? currentValue < baselineValue - epsilon
          : currentValue > baselineValue + epsilon
      const nonRegressed =
        direction === 'lower'
          ? currentValue <= baselineValue + epsilon
          : currentValue >= baselineValue - epsilon
      const denominator = Math.abs(baselineValue) > epsilon ? Math.abs(baselineValue) : null
      const rawDeltaPct =
        denominator === null
          ? null
          : direction === 'lower'
            ? ((baselineValue - currentValue) / denominator) * 100
            : ((currentValue - baselineValue) / denominator) * 100

      return {
        metric,
        label: baselineMetricLabel(metric),
        direction,
        baseline: baselineValue,
        current: currentValue,
        delta,
        deltaPct: rawDeltaPct,
        improved,
        nonRegressed
      }
    })
    .filter((entry): entry is BaselineMetricComparison => entry !== null)

  if (metrics.length === 0) {
    return {
      caseId,
      metrics: [],
      passed: false,
      detail: `No comparable primary metrics were available for case ${caseId}.`
    }
  }

  const improved = metrics.filter((metric) => metric.improved)
  const regressed = metrics.filter((metric) => !metric.nonRegressed)
  const passed = improved.length > 0 && regressed.length === 0
  const comparisons = metrics
    .map((metric) => {
      const trend = metric.improved ? 'improved' : metric.nonRegressed ? 'held' : 'regressed'
      return `${baselineMetricLabel(metric.metric)} ${trend} (${formatBaselineMetric(
        metric.metric,
        metric.baseline
      )} → ${formatBaselineMetric(metric.metric, metric.current)})`
    })
    .join('; ')

  return {
    caseId,
    metrics,
    passed,
    detail: `Compared against the authored baseline on case ${caseId}: ${comparisons}.`
  }
}

export function caseRubricTestId(caseId: string, kind: CheckResultKind, checkId: string): string {
  return `case.${hostSafeToken(caseId)}.${kind}.${hostSafeToken(checkId)}`
}

function questionCheckScope(): string {
  return 'question'
}

function normalizeQuestionRowStatus(status: CheckStatus): QuestionTestStatus {
  if (status === 'skipped') return 'pending'
  return status === 'passed' ? 'passed' : 'failed'
}

const QuestionTypeSchema = z.enum([
  'fix',
  'build-budget',
  'optimize',
  'open-build',
  'scaling',
  'ha-chaos',
  'tradeoff'
])

const QuestionEntryFormatSchema = z.enum([
  'blank-canvas',
  'requirements-first',
  'partial-scaffold',
  'broken-scaffold',
  'baseline-optimize',
  'locked-lab'
])

const NFRTargetSchema = z.object({
  metric: z.enum(['latency_p99', 'latency_p50', 'availability', 'error_rate', 'throughput']),
  operator: z.enum(['<', '<=', '>', '>=']),
  value: z.number().finite(),
  unit: z.enum(['ms', 'percent', 'req_per_sec', 'nines']),
  description: z.string().min(1)
})

const ScaleParametersSchema = z
  .object({
    dau: z.number().finite().nonnegative().optional(),
    peakRps: z.number().finite().nonnegative().optional(),
    readWriteRatio: z.number().finite().min(0).max(100).optional(),
    storageGb: z.number().finite().nonnegative().optional(),
    retentionDays: z.number().finite().nonnegative().optional(),
    growthRatePercent: z.number().finite().nonnegative().optional()
  })
  .default({})

const QuestionPromptSchema = z.object({
  text: z.string().min(1),
  functionalRequirements: z.array(z.string().min(1)),
  nonFunctionalRequirements: z.array(NFRTargetSchema),
  scale: ScaleParametersSchema,
  additionalContext: z.string().min(1).optional()
})

const SimulationVerdictScaffoldSchema = z.custom<SimulationVerdict>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    (value as { version?: unknown }).version === SIMULATION_VERDICT_VERSION,
  'baselineVerdict must be a SimulationVerdict'
)

const QuestionScaffoldSchema = z
  .object({
    type: z.enum(['empty', 'partial', 'complete']),
    topology: TopologyJSONSchema.optional(),
    lockedNodeIds: z.array(z.string().min(1)).optional(),
    lockedEdgeIds: z.array(z.string().min(1)).optional(),
    baselineVerdict: SimulationVerdictScaffoldSchema.optional()
  })
  .superRefine((scaffold, ctx) => {
    if (scaffold.type !== 'empty' && !scaffold.topology) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['topology'],
        message: `Scaffold type '${scaffold.type}' requires a topology.`
      })
    }
  })

const ComponentTypeSchema = ComponentNodeSchema.shape.type
const ComponentCategorySchema = ComponentNodeSchema.shape.category
const EdgeModeSchema = EdgeDefinitionSchema.shape.mode

const StructuralRuleSchema: z.ZodType<StructuralRule> = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_component'),
    componentType: ComponentTypeSchema,
    minCount: z.number().int().positive().optional()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_category'),
    category: ComponentCategorySchema,
    minCount: z.number().int().positive().optional()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_edge'),
    fromType: ComponentTypeSchema,
    toType: ComponentTypeSchema,
    mode: EdgeModeSchema.optional()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('max_component_count'),
    componentType: ComponentTypeSchema,
    maxCount: z.number().int().nonnegative()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_redundancy'),
    componentType: ComponentTypeSchema,
    minReplicas: z.number().int().positive()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('forbids_component'),
    componentType: ComponentTypeSchema
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_connected_graph')
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_single_source')
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('min_node_count'),
    count: z.number().int().nonnegative()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('max_node_count'),
    count: z.number().int().nonnegative()
  }),
  z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.literal('requires_path'),
    fromType: ComponentTypeSchema,
    toType: ComponentTypeSchema,
    viaType: ComponentTypeSchema.optional()
  })
])

const QuestionConstraintsSchema = z.object({
  allowedNodeTypes: z.array(ComponentTypeSchema).optional(),
  forbiddenNodeTypes: z.array(ComponentTypeSchema).optional(),
  questionOwnedConfigPaths: z.array(z.string().min(1)).optional(),
  maxNodeCount: z.number().int().positive().optional(),
  maxBudget: z.number().finite().nonnegative().optional(),
  maxTotalWorkers: z.number().int().nonnegative().optional(),
  canModifyScaffold: z.boolean(),
  canRemoveScaffoldNodes: z.boolean()
})

const QuestionSuiteCaseSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1).optional(),
  global: GlobalConfigSchema.partial().optional(),
  workload: WorkloadProfileSchema.partial().optional(),
  faults: z.array(FaultSpecSchema).optional(),
  invariants: z.array(InvariantCheckSchema).optional(),
  experiment: QuestionCaseExperimentSchema.optional()
})

const RubricCheckSchema: z.ZodType<RubricCheck> = z
  .object({
    id: z.string().min(1),
    description: z.string().min(1),
    kind: z.enum(['topology', 'simulation', 'invariant']).optional(),
    metric: z.string().min(1),
    op: z.enum(['<', '<=', '>', '>=', '==', '!=']),
    value: z.number().finite(),
    points: z.number().int().positive().optional()
  })
  .superRefine((check, ctx) => {
    const kind = inferRubricCheckKind(check)

    if (kind === 'topology' && !check.metric.startsWith('topology.')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metric'],
        message: "Topology rubric checks must use 'topology.*' metrics."
      })
    }

    if (kind === 'invariant' && !isInvariantMetric(check.metric)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metric'],
        message:
          "Invariant rubric checks must use invariant-derived metrics such as 'invariantViolations.count'."
      })
    }
  })

const RubricSchema: z.ZodType<Rubric> = z.object({
  version: z.string().optional(),
  id: z.string().min(1).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  // Classroom questions may keep the engine rubric empty because their
  // objective-backed checks compile into structural/invariant/rubric evidence
  // at launch time. QuestionPackageSchema enforces that one of these two
  // scoring contracts is present.
  checks: z.array(RubricCheckSchema)
})

const QuestionSuiteSchema = z.object({
  name: z.string().min(1),
  cases: z.array(QuestionSuiteCaseSchema).min(1),
  visibleToStudent: z.boolean(),
  dryRunCase: QuestionSuiteCaseSchema.optional()
})

function validateUniqueIds(
  entries: readonly { id: string }[],
  path: (string | number)[],
  label: string,
  ctx: z.RefinementCtx
): void {
  const seen = new Map<string, number>()
  for (const [index, entry] of entries.entries()) {
    const previous = seen.get(entry.id)
    if (previous !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...path, index, 'id'],
        message: `${label} ids must be unique; duplicate '${entry.id}' also appears at index ${previous}.`
      })
      continue
    }

    seen.set(entry.id, index)
  }
}

const StructuralCheckResultSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().min(1).optional()
})

export const StructuralEvaluationSchema: z.ZodType<StructuralEvaluation> = z
  .object({
    version: z.literal(STRUCTURAL_RULES_VERSION),
    checks: z.array(StructuralCheckResultSchema),
    passed: z.boolean()
  })
  .superRefine((value, ctx) => {
    const computedPassed = value.checks.every((check) => check.passed)
    if (value.passed !== computedPassed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['passed'],
        message: 'Structural evaluation passed flag must match its checks.'
      })
    }
  })

export const HostTestSchema: z.ZodType<HostTest> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().min(1).optional()
})

export const HostContractSchema: z.ZodType<HostContract> = z
  .object({
    tests: z.array(HostTestSchema),
    totalTests: z.number().int().nonnegative(),
    passedTests: z.number().int().nonnegative(),
    allPassed: z.boolean()
  })
  .superRefine((value, ctx) => {
    const totalTests = value.tests.length
    const passedTests = value.tests.filter((test) => test.passed).length
    const allPassed = totalTests > 0 && passedTests === totalTests

    if (value.totalTests !== totalTests) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['totalTests'],
        message: 'totalTests must match tests.length.'
      })
    }

    if (value.passedTests !== passedTests) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['passedTests'],
        message: 'passedTests must match the number of passed tests.'
      })
    }

    if (value.allPassed !== allPassed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allPassed'],
        message: 'allPassed must match the test results.'
      })
    }
  })

const RubricCheckResultSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(['topology', 'simulation', 'invariant', 'execution']),
  metric: z.string().min(1).optional(),
  op: z.enum(['<', '<=', '>', '>=', '==', '!=']).optional(),
  value: z.number().finite().optional(),
  actual: z.union([z.number().finite(), z.null()]),
  status: z.enum(['passed', 'failed', 'skipped']),
  passed: z.boolean(),
  points: z.number().int().nonnegative(),
  awarded: z.number().int().nonnegative(),
  detail: z.string().min(1).optional()
}) as z.ZodType<CheckResult>

const RubricResultSchema: z.ZodType<RubricResult> = z.object({
  version: z.literal(RUBRIC_VERSION),
  rubricId: z.string().min(1).optional(),
  checks: z.array(RubricCheckResultSchema),
  score: z.object({
    earned: z.number().finite(),
    possible: z.number().finite(),
    fraction: z.number().finite()
  }),
  passed: z.boolean()
})

const GradedCaseResultSchema: z.ZodType<GradedCaseResult> = z.object({
  id: z.string().min(1),
  ran: z.boolean(),
  executionStatus: z.enum(['completed', 'failed', 'skipped']),
  error: z.string().min(1).optional(),
  rubric: RubricResultSchema.optional()
})

export const GradedEvaluationBatchSchema: z.ZodType<GradedEvaluationBatch> = z
  .object({
    version: z.literal(RUBRIC_VERSION),
    suite: z.string().min(1).optional(),
    rubricId: z.string().min(1).optional(),
    question: RubricResultSchema.optional(),
    cases: z.array(GradedCaseResultSchema),
    score: z.object({
      earned: z.number().finite(),
      possible: z.number().finite(),
      fraction: z.number().finite()
    }),
    passed: z.boolean(),
    summary: z.object({
      total: z.number().int().nonnegative(),
      ran: z.number().int().nonnegative(),
      errored: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      totalChecks: z.number().int().nonnegative(),
      passedChecks: z.number().int().nonnegative(),
      failedChecks: z.number().int().nonnegative(),
      skippedChecks: z.number().int().nonnegative()
    })
  })
  .superRefine((value, ctx) => {
    const total = value.cases.length
    const ran = value.cases.filter((entry) => entry.ran).length
    const errored = total - ran
    const passed = value.cases.filter((entry) => entry.rubric?.passed).length
    const failed = total - passed
    const allChecks = [
      ...(value.question?.checks ?? []),
      ...value.cases.flatMap((entry) => entry.rubric?.checks ?? [])
    ]
    const passedChecks = allChecks.filter((check) => check.status === 'passed').length
    const failedChecks = allChecks.filter((check) => check.status === 'failed').length
    const skippedChecks = allChecks.filter((check) => check.status === 'skipped').length
    const possible =
      (value.question?.score.possible ?? 0) +
      value.cases.reduce((sum, entry) => sum + (entry.rubric?.score.possible ?? 0), 0)
    const earned =
      (value.question?.score.earned ?? 0) +
      value.cases.reduce((sum, entry) => sum + (entry.rubric?.score.earned ?? 0), 0)
    const fraction = possible > 0 ? earned / possible : 1

    if (value.summary.total !== total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'total'],
        message: 'summary.total must match cases.length.'
      })
    }

    if (value.summary.ran !== ran) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'ran'],
        message: 'summary.ran must match the number of ran cases.'
      })
    }

    if (value.summary.errored !== errored) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'errored'],
        message: 'summary.errored must match the number of unran cases.'
      })
    }

    if (value.summary.passed !== passed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'passed'],
        message: 'summary.passed must match the number of passed rubric results.'
      })
    }

    if (value.summary.failed !== failed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'failed'],
        message: 'summary.failed must match total - passed.'
      })
    }

    if (value.summary.totalChecks !== allChecks.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'totalChecks'],
        message: 'summary.totalChecks must match the flattened check count.'
      })
    }

    if (value.summary.passedChecks !== passedChecks) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'passedChecks'],
        message: 'summary.passedChecks must match the number of passed checks.'
      })
    }

    if (value.summary.failedChecks !== failedChecks) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'failedChecks'],
        message: 'summary.failedChecks must match the number of failed checks.'
      })
    }

    if (value.summary.skippedChecks !== skippedChecks) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'skippedChecks'],
        message: 'summary.skippedChecks must match the number of skipped checks.'
      })
    }

    if (value.score.earned !== earned) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['score', 'earned'],
        message: 'score.earned must match aggregated rubric scores.'
      })
    }

    if (value.score.possible !== possible) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['score', 'possible'],
        message: 'score.possible must match aggregated rubric scores.'
      })
    }

    if (value.score.fraction !== fraction) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['score', 'fraction'],
        message: 'score.fraction must match earned / possible.'
      })
    }
  })

const ClassroomGradeInfoSchema: z.ZodType<ClassroomGradeInfo> = z.object({
  abstraction: z.enum(['classroom', 'guided']),
  feedback: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      passed: z.boolean(),
      detail: z.string().min(1).optional()
    })
  ),
  issues: z.array(z.object({ nodeId: z.string().min(1), message: z.string().min(1) })),
  misconceptions: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      message: z.string().min(1),
      nudge: z.string().min(1).optional(),
      objectiveId: z.string().min(1).optional()
    })
  )
})

const AttemptGradeSchema: z.ZodType<AttemptGrade> = z.object({
  structural: StructuralEvaluationSchema,
  experiments: z.array(QuestionExperimentCaseResultSchema).optional(),
  classroom: ClassroomGradeInfoSchema.optional(),
  graded: GradedEvaluationBatchSchema,
  contract: HostContractSchema
})

const IsoTimestampSchema = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Expected an ISO timestamp.')

const AttemptStatusSchema = z.enum([
  'DRAFT',
  'AUTOSAVED',
  'SUBMITTED',
  'GRADING',
  'GRADED',
  'LOCKED'
])

const LastDryRunSchema = z.object({
  timestamp: IsoTimestampSchema,
  grade: AttemptGradeSchema
})

const GradeSnapshotSchema = z.object({
  gradedAt: IsoTimestampSchema,
  result: AttemptGradeSchema
})

export const QuestionPackageSchema: z.ZodType<QuestionPackage> = z
  .object({
    version: z.literal(QUESTION_PACKAGE_VERSION).default(QUESTION_PACKAGE_VERSION),
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1).optional(),
    difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'expert']),
    tags: z.array(z.string().min(1)).optional(),
    estimatedTimeMinutes: z.number().int().positive().optional(),
    type: QuestionTypeSchema,
    entryFormat: QuestionEntryFormatSchema.optional(),
    prompt: QuestionPromptSchema,
    scaffold: QuestionScaffoldSchema,
    constraints: QuestionConstraintsSchema,
    builderPolicy: BuilderPolicySchema.optional(),
    structuralRules: z.array(StructuralRuleSchema).optional(),
    semanticCriteria: z.array(SemanticCriterionSchema).optional(),
    justify: z.array(JustifyPromptSchema).optional(),
    budget: BudgetSchema.optional(),
    workloadCategory: WorkloadCategorySchema.optional(),
    domains: z.array(QuestionDomainSchema).nonempty().optional(),
    concepts: z.array(z.string().min(1)).nonempty().optional(),
    suite: QuestionSuiteSchema,
    rubric: RubricSchema,
    classroom: ClassroomSettingsSchema.optional(),
    author: z.string().min(1).optional(),
    createdAt: IsoTimestampSchema.optional()
  })
  .superRefine((pkg, ctx) => {
    const hasScoredClassroomCheck =
      pkg.classroom?.checks?.some((check) => check.severity !== 'feedback') ?? false
    if (pkg.rubric.checks.length === 0 && !hasScoredClassroomCheck) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rubric', 'checks'],
        message: 'Add at least one rubric check or a scored Classroom check.'
      })
    }
    validateUniqueIds(pkg.suite.cases, ['suite', 'cases'], 'Question suite case', ctx)
    validateUniqueIds(pkg.rubric.checks, ['rubric', 'checks'], 'Rubric check', ctx)
    if (pkg.structuralRules) {
      validateUniqueIds(pkg.structuralRules, ['structuralRules'], 'Structural rule', ctx)
    }
    if (pkg.semanticCriteria) {
      validateUniqueIds(pkg.semanticCriteria, ['semanticCriteria'], 'Semantic criterion', ctx)
    }
    if (pkg.justify) {
      validateUniqueIds(pkg.justify, ['justify'], 'Justify prompt', ctx)
    }
  })

export const AttemptStateSchema: z.ZodType<AttemptState> = z
  .object({
    version: z.literal(ATTEMPT_STATE_VERSION).default(ATTEMPT_STATE_VERSION),
    attemptId: z.string().min(1),
    questionId: z.string().min(1),
    topology: TopologyJSONSchema,
    status: AttemptStatusSchema,
    startedAt: IsoTimestampSchema,
    lastSavedAt: IsoTimestampSchema,
    submittedAt: IsoTimestampSchema.optional(),
    testRunCount: z.number().int().nonnegative(),
    predictions: z.record(z.string(), z.union([z.number().finite(), z.string()])).optional(),
    lastDryRun: LastDryRunSchema.optional(),
    grade: GradeSnapshotSchema.optional()
  })
  .superRefine((attempt, ctx) => {
    if (
      (attempt.status === 'SUBMITTED' ||
        attempt.status === 'GRADED' ||
        attempt.status === 'LOCKED') &&
      !attempt.submittedAt
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['submittedAt'],
        message: `Attempt status '${attempt.status}' requires submittedAt.`
      })
    }

    if ((attempt.status === 'GRADED' || attempt.status === 'LOCKED') && !attempt.grade) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['grade'],
        message: `Attempt status '${attempt.status}' requires a persisted grade.`
      })
    }
  })

function formatSchemaIssues(label: string, issues: z.ZodIssue[]): string {
  const [first, ...rest] = issues
  const firstMessage = first
    ? `${first.path.length > 0 ? `${first.path.join('.')}: ` : ''}${first.message}`
    : 'unknown validation error'
  return `${label} validation failed: ${firstMessage}${rest.length > 0 ? ` (+${rest.length} more)` : ''}`
}

export function parseQuestionPackage(input: unknown): QuestionPackage {
  const parsed = QuestionPackageSchema.safeParse(input)
  if (!parsed.success) {
    throw new Error(formatSchemaIssues('Question package', parsed.error.issues))
  }

  return parsed.data
}

function hasQuestionTag(question: Pick<QuestionPackage, 'tags'>, tag: string): boolean {
  return question.tags?.some((value) => value.toLowerCase() === tag.toLowerCase()) ?? false
}

/**
 * Resolve the learner-facing entry style for both new and legacy questions.
 * This lets us add explicit `entryFormat` metadata without breaking the existing
 * authored bank, where the effective format was previously encoded implicitly in
 * scaffold shape, tags, and a few question archetypes.
 */
export function resolveQuestionEntryFormat(
  question: Pick<QuestionPackage, 'entryFormat' | 'tags' | 'type' | 'scaffold' | 'constraints'>
): QuestionEntryFormat {
  if (question.entryFormat) {
    return question.entryFormat
  }

  if (
    hasQuestionTag(question, 'lab') ||
    (question.scaffold.type === 'complete' &&
      question.constraints.canModifyScaffold === false &&
      question.constraints.canRemoveScaffoldNodes === false &&
      (question.constraints.allowedNodeTypes?.length ?? 0) === 0)
  ) {
    return 'locked-lab'
  }

  if (question.type === 'fix') {
    return 'broken-scaffold'
  }

  if (question.type === 'optimize') {
    return 'baseline-optimize'
  }

  if (question.scaffold.type === 'empty') {
    return 'blank-canvas'
  }

  return 'partial-scaffold'
}

export function formatQuestionEntryFormat(entryFormat: QuestionEntryFormat): string {
  switch (entryFormat) {
    case 'blank-canvas':
      return 'Blank Canvas'
    case 'requirements-first':
      return 'Requirements-First'
    case 'partial-scaffold':
      return 'Partial Scaffold'
    case 'broken-scaffold':
      return 'Broken Scaffold'
    case 'baseline-optimize':
      return 'Baseline Optimize'
    case 'locked-lab':
      return 'Locked Lab'
  }
}

export function parseAttemptState(input: unknown, expectedQuestionId?: string): AttemptState {
  const parsed = AttemptStateSchema.safeParse(input)
  if (!parsed.success) {
    throw new Error(formatSchemaIssues('Attempt state', parsed.error.issues))
  }

  if (expectedQuestionId && parsed.data.questionId !== expectedQuestionId) {
    throw new Error(
      `Attempt state validation failed: questionId '${parsed.data.questionId}' does not match expected '${expectedQuestionId}'.`
    )
  }

  return parsed.data
}

function buildAttemptId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `attempt-${Date.now()}`
}

function stableNow(now?: string): string {
  return now ?? new Date().toISOString()
}

export function createAttemptState({
  questionId,
  topology,
  now,
  attemptId
}: {
  questionId: string
  topology: TopologyJSON
  now?: string
  attemptId?: string
}): AttemptState {
  const timestamp = stableNow(now)
  return {
    version: ATTEMPT_STATE_VERSION,
    attemptId: attemptId ?? buildAttemptId(),
    questionId,
    topology,
    status: 'DRAFT',
    startedAt: timestamp,
    lastSavedAt: timestamp,
    testRunCount: 0
  }
}

function baseAttemptForQuestion(
  current: AttemptState | null,
  questionId: string,
  topology: TopologyJSON,
  now?: string
): AttemptState {
  if (!current || current.questionId !== questionId) {
    return createAttemptState({ questionId, topology, now })
  }

  return current
}

export function markAttemptGrading(
  current: AttemptState | null,
  {
    questionId,
    topology,
    now
  }: {
    questionId: string
    topology: TopologyJSON
    now?: string
  }
): AttemptState {
  const timestamp = stableNow(now)
  const base = baseAttemptForQuestion(current, questionId, topology, timestamp)

  return {
    ...base,
    topology,
    status: 'GRADING',
    lastSavedAt: timestamp
  }
}

/**
 * Freezes an attempt (host `lock` command): no further autosave, grading, or
 * submission. Preserves the current topology and grade so the frozen state is
 * exactly what the student had.
 */
export function lockAttempt(current: AttemptState | null, now?: string): AttemptState | null {
  if (!current) {
    return null
  }
  return {
    ...current,
    status: 'LOCKED',
    lastSavedAt: stableNow(now)
  }
}

export function autosaveAttempt(
  current: AttemptState | null,
  {
    questionId,
    topology,
    now
  }: {
    questionId: string
    topology: TopologyJSON
    now?: string
  }
): AttemptState {
  const timestamp = stableNow(now)
  const base = baseAttemptForQuestion(current, questionId, topology, timestamp)

  if (isAttemptCurrentForTopology(base, topology) || base.status === 'LOCKED') {
    return base
  }

  return {
    ...base,
    topology,
    status: 'AUTOSAVED',
    lastSavedAt: timestamp,
    submittedAt: undefined,
    lastDryRun: undefined,
    grade: undefined
  }
}

export function recordDryRunGrade(
  current: AttemptState,
  {
    topology,
    grade,
    now
  }: {
    topology: TopologyJSON
    grade: AttemptGrade
    now?: string
  }
): AttemptState {
  const timestamp = stableNow(now)
  return {
    ...current,
    topology,
    status: 'DRAFT',
    lastSavedAt: timestamp,
    testRunCount: current.testRunCount + 1,
    lastDryRun: {
      timestamp,
      grade
    }
  }
}

export function recordSubmittedGrade(
  current: AttemptState,
  {
    topology,
    grade,
    now
  }: {
    topology: TopologyJSON
    grade: AttemptGrade
    now?: string
  }
): AttemptState {
  const timestamp = stableNow(now)
  return {
    ...current,
    topology,
    status: 'GRADED',
    lastSavedAt: timestamp,
    submittedAt: current.submittedAt ?? timestamp,
    grade: {
      gradedAt: timestamp,
      result: grade
    }
  }
}

export function recoverAttemptAfterGradingError(
  current: AttemptState | null,
  now?: string
): AttemptState | null {
  if (!current) {
    return null
  }

  return {
    ...current,
    status: current.grade ? 'GRADED' : 'DRAFT',
    lastSavedAt: stableNow(now)
  }
}

export function resumePersistedAttempt(
  current: AttemptState | null,
  now?: string
): AttemptState | null {
  if (!current) {
    return null
  }

  if (current.status !== 'GRADING' && current.status !== 'SUBMITTED') {
    return current
  }

  return {
    ...current,
    status: current.grade ? 'GRADED' : 'AUTOSAVED',
    lastSavedAt: stableNow(now),
    submittedAt: current.grade ? current.submittedAt : undefined
  }
}

function buildSkippedGradedBatch(
  pkg: QuestionPackage,
  topology: TopologyJSON,
  reason: string
): GradedEvaluationBatch {
  const syntheticBatch: EvaluationBatch = {
    version: '1.0',
    ...(pkg.suite.name ? { suite: pkg.suite.name } : {}),
    results: pkg.suite.cases.map((testCase) => ({
      id: testCase.id,
      ok: false as const,
      error: reason
    })),
    summary: {
      total: pkg.suite.cases.length,
      succeeded: 0,
      failed: pkg.suite.cases.length
    }
  }

  return gradeQuestionBatch(pkg.rubric, topology, syntheticBatch, {
    unresolvedCaseStatus: 'skipped',
    unresolvedCaseDetail: reason || EXECUTION_SKIPPED_DETAIL
  })
}

function flattenStructuralRows(structural: StructuralEvaluation): AttemptCheckRow[] {
  return structural.checks.map((check) => ({
    id: structuralTestId(check.id),
    name: check.description,
    scope: 'topology',
    kind: 'topology',
    status: check.passed ? 'passed' : 'failed',
    passed: check.passed,
    pointsEarned: 0,
    pointsPossible: 0,
    ...(check.detail ? { detail: check.detail } : {})
  }))
}

function flattenConstraintRows(constraints: ConstraintEvaluation | undefined): AttemptCheckRow[] {
  if (!constraints) {
    return []
  }

  return constraints.checks.map((check) => ({
    id: constraintTestId(check.id),
    name: check.description,
    scope: 'constraints',
    kind: 'topology',
    status: check.passed ? 'passed' : 'failed',
    passed: check.passed,
    pointsEarned: 0,
    pointsPossible: 0,
    ...(check.detail ? { detail: check.detail } : {})
  }))
}

function flattenQuestionRubricRows(result: RubricResult | undefined): AttemptCheckRow[] {
  if (!result) {
    return []
  }

  return result.checks.map((check) => ({
    id: topologyRubricTestId(check.id),
    name: check.description,
    scope: questionCheckScope(),
    kind: check.kind,
    status: check.status,
    passed: check.passed,
    pointsEarned: check.awarded,
    pointsPossible: check.points,
    ...(check.detail ? { detail: check.detail } : {})
  }))
}

function flattenCaseRubricRows(entry: GradedCaseResult): AttemptCheckRow[] {
  return (entry.rubric?.checks ?? []).map((check) => ({
    id: caseRubricTestId(entry.id, check.kind, check.id),
    name:
      check.id === EXECUTION_CHECK_ID ? `Case ${entry.id} execution completed` : check.description,
    scope: entry.id,
    kind: check.kind,
    status: check.status,
    passed: check.passed,
    pointsEarned: check.awarded,
    pointsPossible: check.points,
    ...(check.detail ? { detail: check.detail } : {})
  }))
}

function flattenSemanticRows(semantic: SemanticEvaluation | undefined): AttemptCheckRow[] {
  if (!semantic) {
    return []
  }
  return semantic.results.map((result) => ({
    id: semanticTestId(result.id),
    name: result.description ?? result.id,
    scope: 'topology',
    kind: 'topology',
    // A partial credit is not a full pass in the boolean collapse.
    status: result.outcome === 'passed' ? 'passed' : 'failed',
    passed: result.outcome === 'passed',
    pointsEarned: result.pointsEarned,
    pointsPossible: result.pointsPossible,
    ...(result.detail ? { detail: result.detail } : {})
  }))
}

function flattenJustificationRows(
  justification: JustificationResult[] | undefined
): AttemptCheckRow[] {
  if (!justification) {
    return []
  }
  return justification.map((result) => ({
    id: justifyTestId(result.promptId),
    name: `Justification: ${result.promptId}`,
    scope: 'topology',
    kind: 'topology',
    // A missing/partial/failed justification is not a full pass in the collapse.
    status: result.outcome === 'passed' ? 'passed' : 'failed',
    passed: result.outcome === 'passed',
    pointsEarned: 0,
    pointsPossible: 0,
    ...(result.detail ? { detail: result.detail } : {})
  }))
}

function flattenBudgetRows(budget: BudgetEvaluation | undefined): AttemptCheckRow[] {
  if (!budget) {
    return []
  }
  return [
    {
      id: budgetTestId(),
      name:
        budget.unit === 'cost'
          ? `Budget: ${formatUsdPerHour(budget.actual)} / ${formatUsdPerHour(budget.cap)}`
          : `Budget: ${budget.actual} / ${budget.cap} ${budget.unit}`,
      scope: 'budget',
      kind: 'topology',
      status: budget.withinBudget ? 'passed' : 'failed',
      passed: budget.withinBudget,
      pointsEarned: 0,
      pointsPossible: 0,
      ...(budget.detail ? { detail: budget.detail } : {})
    }
  ]
}

function flattenBaselineComparisonRows(
  comparison: BaselineComparisonEvaluation | undefined
): AttemptCheckRow[] {
  if (!comparison) {
    return []
  }

  return [
    {
      id: baselineComparisonTestId(),
      name: 'Beat the baseline on primary metrics',
      scope: 'comparison',
      kind: 'topology',
      status: comparison.passed ? 'passed' : 'failed',
      passed: comparison.passed,
      pointsEarned: 0,
      pointsPossible: 0,
      detail: comparison.detail
    }
  ]
}

export function flattenAttemptCheckRows(grade: AttemptGrade): AttemptCheckRow[] {
  return [
    ...flattenStructuralRows(grade.structural),
    ...flattenConstraintRows(grade.constraints),
    ...flattenSemanticRows(grade.semantic),
    ...flattenJustificationRows(grade.justification),
    ...flattenBudgetRows(grade.budget),
    ...flattenBaselineComparisonRows(grade.baselineComparison),
    ...flattenQuestionRubricRows(grade.graded.question),
    ...grade.graded.cases.flatMap((entry) => flattenCaseRubricRows(entry))
  ]
}

/**
 * Collapses a graded batch to the boolean host contract. Every rubric check
 * across topology + question + case scopes becomes one host-visible row.
 * `allPassed` is the question-level gate: every row must be green.
 */
export function toHostContract(
  structural: StructuralEvaluation,
  graded: GradedEvaluationBatch,
  constraints?: ConstraintEvaluation,
  semantic?: SemanticEvaluation,
  justification?: JustificationResult[],
  budget?: BudgetEvaluation,
  baselineComparison?: BaselineComparisonEvaluation
): HostContract {
  const tests: HostTest[] = flattenAttemptCheckRows({
    structural,
    ...(constraints ? { constraints } : {}),
    semantic,
    ...(justification ? { justification } : {}),
    ...(budget ? { budget } : {}),
    ...(baselineComparison ? { baselineComparison } : {}),
    graded,
    contract: { tests: [], totalTests: 0, passedTests: 0, allPassed: false }
  }).map((row) => ({
    id: row.id,
    name: row.name,
    passed: row.passed,
    ...(row.detail ? { detail: row.detail } : {})
  }))

  const passedTests = tests.filter((test) => test.passed).length
  return {
    tests,
    totalTests: tests.length,
    passedTests,
    allPassed: tests.length > 0 && passedTests === tests.length
  }
}

/**
 * Builds the question-facing tests list shown in the simulator or a host embed.
 * Before grading, it renders the authored checks as pending rows. After grading,
 * it overlays the actual contract results while preserving authored ordering.
 */
export function buildQuestionTestRows(
  pkg: QuestionPackage,
  grade?: AttemptGrade | null
): QuestionTestRow[] {
  const authoredRows: QuestionTestRow[] = [
    ...(pkg.structuralRules ?? []).map((rule) => ({
      id: structuralTestId(rule.id),
      name: rule.description,
      scope: 'topology',
      status: 'pending' as const
    })),
    ...((pkg.constraints.allowedNodeTypes?.length ?? 0) > 0
      ? [
          {
            id: constraintTestId('allowed-node-types'),
            name: `Use only allowed component types (${pkg.constraints.allowedNodeTypes!.join(', ')})`,
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...((pkg.constraints.forbiddenNodeTypes?.length ?? 0) > 0
      ? [
          {
            id: constraintTestId('forbidden-node-types'),
            name: `Avoid forbidden component types (${pkg.constraints.forbiddenNodeTypes!.join(', ')})`,
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...(pkg.constraints.maxNodeCount !== undefined
      ? [
          {
            id: constraintTestId('max-node-count'),
            name: `Keep node count within ${pkg.constraints.maxNodeCount}`,
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...(pkg.constraints.maxBudget !== undefined
      ? [
          {
            id: constraintTestId('max-budget'),
            name: `Keep provisioned spend within ${formatUsdPerHour(pkg.constraints.maxBudget)}`,
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...(pkg.constraints.maxTotalWorkers !== undefined
      ? [
          {
            id: constraintTestId('max-total-workers'),
            name: `Keep derived total workers within ${pkg.constraints.maxTotalWorkers}`,
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...(isBuilderPolicyRestrictive(pkg.builderPolicy)
      ? [
          {
            id: constraintTestId('builder-policy'),
            name: builderPolicyCheckName(pkg.builderPolicy),
            scope: 'constraints',
            status: 'pending' as const
          }
        ]
      : []),
    ...(pkg.semanticCriteria ?? []).map((criterion) => ({
      id: semanticTestId(criterion.id),
      name: criterion.description ?? criterion.id,
      scope: 'design',
      status: 'pending' as const
    })),
    ...(pkg.justify ?? []).map((prompt) => ({
      id: justifyTestId(prompt.id),
      name: `Justify: ${prompt.decision}`,
      scope: 'justification',
      status: 'pending' as const
    })),
    ...(pkg.budget
      ? [
          {
            id: budgetTestId(),
            name: `Budget: within ${pkg.budget.cap} ${pkg.budget.unit}`,
            scope: 'budget',
            status: 'pending' as const
          }
        ]
      : []),
    ...(pkg.scaffold.baselineVerdict
      ? [
          {
            id: baselineComparisonTestId(),
            name: 'Beat the baseline on primary metrics',
            scope: 'comparison',
            status: 'pending' as const
          }
        ]
      : []),
    ...pkg.rubric.checks
      .filter((check) => inferRubricCheckKind(check) === 'topology')
      .map((check) => ({
        id: topologyRubricTestId(check.id),
        name: check.description,
        scope: questionCheckScope(),
        status: 'pending' as const
      })),
    ...pkg.suite.cases.flatMap((testCase) =>
      testCase.experiment
        ? [
            {
              id: caseRubricTestId(testCase.id, 'simulation', EXPERIMENT_VERDICT_CHECK_ID),
              name: `Chaos experiment "${describeCaseExperiment(testCase.experiment)}" passes`,
              scope: testCase.id,
              status: 'pending' as const
            }
          ]
        : pkg.rubric.checks
            .filter((check) => inferRubricCheckKind(check) !== 'topology')
            .map((check) => ({
              id: caseRubricTestId(testCase.id, inferRubricCheckKind(check), check.id),
              name: check.description,
              scope: testCase.id,
              status: 'pending' as const
            }))
    )
  ]

  if (!grade) {
    return authoredRows
  }

  const byId = new Map(flattenAttemptCheckRows(grade).map((row) => [row.id, row]))

  const rows = authoredRows.map((row) => {
    const gradedRow = byId.get(row.id)
    if (!gradedRow) {
      return row
    }

    return {
      id: gradedRow.id,
      // Keep the authored label (more descriptive than the flattened graded name).
      name: row.name,
      scope: row.scope,
      status: normalizeQuestionRowStatus(gradedRow.status),
      ...(gradedRow.detail ? { detail: gradedRow.detail } : {})
    }
  })
  const authoredIds = new Set(authoredRows.map((row) => row.id))
  for (const extra of flattenAttemptCheckRows(grade)) {
    if (authoredIds.has(extra.id) || extra.status === 'passed') {
      continue
    }
    rows.push({
      id: extra.id,
      name: extra.name,
      scope: extra.scope,
      status: normalizeQuestionRowStatus(extra.status),
      ...(extra.detail ? { detail: extra.detail } : {})
    })
  }

  return rows
}

export function topologySnapshotSignature(topology: TopologyJSON): string {
  return stableSerialize(topology)
}

export function isAttemptCurrentForTopology(
  attempt: AttemptState | null | undefined,
  topology: TopologyJSON | null | undefined
): boolean {
  if (!attempt || !topology) {
    return false
  }

  return topologySnapshotSignature(attempt.topology) === topologySnapshotSignature(topology)
}

export function resolveVisibleAttemptGrade(
  attempt: AttemptState | null | undefined,
  topology: TopologyJSON | null | undefined
): AttemptGrade | null {
  if (!isAttemptCurrentForTopology(attempt, topology)) {
    return null
  }

  return attempt?.grade?.result ?? attempt?.lastDryRun?.grade ?? null
}

export function resolveVisibleAttemptStatus(
  attempt: AttemptState | null | undefined,
  topology: TopologyJSON | null | undefined
): AttemptStatus | 'DRAFT' {
  if (!attempt) {
    return 'DRAFT'
  }

  return isAttemptCurrentForTopology(attempt, topology) ? attempt.status : 'DRAFT'
}

/**
 * Grades a student's submitted topology against a question package: injects the
 * topology as the base for every suite case, applies each case's condition
 * overrides, runs the batch, grades with the package rubric, and collapses to the
 * host contract. Pure — the engine run is injected as `runTopology`.
 */
/** One case's run artifacts, used to seal an EvaluationEnvelope. */
export interface AttemptCaseRun {
  caseId: string
  executionStatus: CaseExecutionStatus
  verdict?: SimulationVerdict
  replayDigest?: ReplayDigest
}

export interface GradedAttempt {
  grade: AttemptGrade
  cases: AttemptCaseRun[]
}

/**
 * Grades an attempt and also surfaces the per-case run artifacts (verdict +
 * bounded replay digest) needed to seal an EvaluationEnvelope at submit time.
 * `gradeAttempt` is the thin wrapper that keeps only the grade — the CLI and
 * existing callers use it and pay nothing for the artifacts they ignore.
 */
/**
 * Evaluates a package's semantic criteria against the student topology, or
 * `undefined` when none are authored.
 *
 * The semantic layer can consume both graph-only evidence (placement, fanout,
 * storage fit, guarded paths) and runtime request-ledger evidence
 * (`requestOutcomes[].stateTimeline`) injected through `SemanticContext`.
 */
function evaluateSemanticCriteriaForPackage(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  ctx: SemanticContext = {}
): SemanticEvaluation | undefined {
  if (!pkg.semanticCriteria || pkg.semanticCriteria.length === 0) {
    return undefined
  }
  return evaluateSemanticCriteria(studentTopology, pkg.semanticCriteria, ctx)
}

/**
 * Grades the package's justify prompts against the student's answers, graph-
 * consistently, or `undefined` when none are authored. Deterministic, no LLM.
 */
function gradeJustificationsForPackage(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  answers: readonly JustificationAnswer[]
): JustificationResult[] | undefined {
  if (!pkg.justify || pkg.justify.length === 0) {
    return undefined
  }
  const ctx = buildJustificationContext(studentTopology, collectScaleNumbers(pkg))
  const answerById = new Map(answers.map((answer) => [answer.promptId, answer]))
  return pkg.justify.map((prompt) => gradeJustification(prompt, answerById.get(prompt.id), ctx))
}

export function gradeAttemptWithArtifacts(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  runTopology: (topology: TopologyJSON) => SimulationOutput,
  justificationAnswers: readonly JustificationAnswer[] = [],
  options: GradeAttemptOptions = {}
): GradedAttempt {
  if (options.abstraction === 'classroom' || options.abstraction === 'guided') {
    return gradeClassroomAttempt(
      pkg,
      studentTopology,
      runTopology,
      justificationAnswers,
      options.abstraction
    )
  }
  return gradeCompiledAttempt(pkg, studentTopology, runTopology, justificationAnswers)
}

/** Structural row that fails a Classroom design containing a component it can't model. */
export const CLASSROOM_COMPONENTS_CHECK_ID = 'classroom.supported-components'

/**
 * Classroom grading: compile the question's Classroom grading set, then rebuild
 * the submission from the question's givens. Only the student's decisions
 * (structure and copy counts) survive; any engine config in the submission is
 * discarded before anything runs.
 */
function gradeClassroomAttempt(
  pkg: QuestionPackage,
  rawTopology: TopologyJSON,
  runTopology: (topology: TopologyJSON) => SimulationOutput,
  justificationAnswers: readonly JustificationAnswer[],
  abstraction: 'classroom' | 'guided'
): GradedAttempt {
  if (!questionAllowsAbstraction(pkg.classroom, abstraction)) {
    const label = abstraction === 'classroom' ? 'Classroom' : 'Guided'
    throw new Error(`Question '${pkg.id}' can't be graded in ${label} mode.`)
  }
  const readiness = classroomReadiness(pkg)
  if (readiness.ready === false) {
    throw new Error(`Question '${pkg.id}' can't be graded in Classroom mode: ${readiness.reason}`)
  }
  const compiledPackage = compileClassroomQuestion(pkg)
  const { topology, issues } = compileClassroomTopology(rawTopology, {
    settings: pkg.classroom,
    abstraction,
    ...classroomRunConditions(pkg)
  })
  const unsupported: StructuralCheckResult[] =
    issues.length > 0
      ? [
          {
            id: CLASSROOM_COMPONENTS_CHECK_ID,
            description: 'Use only components available in Classroom mode',
            passed: false,
            detail: issues.map((issue) => issue.message).join(' ')
          }
        ]
      : []
  const graded = gradeCompiledAttempt(
    compiledPackage,
    topology,
    runTopology,
    justificationAnswers,
    unsupported
  )
  const withDetails = withClassroomFailureDetails(pkg, graded, topology)
  const misconceptions = evaluateClassroomMisconceptions(
    pkg.classroom?.misconceptions ?? [],
    withDetails.grade,
    topology
  )
  return {
    ...withDetails,
    grade: {
      ...withDetails.grade,
      classroom: {
        abstraction,
        feedback: evaluateClassroomFeedback(pkg, topology),
        issues,
        misconceptions
      }
    }
  }
}

/**
 * Replace the rubric's engine wording on failed Classroom checks with the
 * component and the number ("Server ×12: 83.3% (target 80%)"), in both the
 * graded batch and the host contract.
 */
function withClassroomFailureDetails(
  pkg: QuestionPackage,
  graded: GradedAttempt,
  topology: TopologyJSON
): GradedAttempt {
  const checks = new Map((pkg.classroom?.checks ?? []).map((check) => [check.id, check]))
  if (checks.size === 0) return graded
  const verdicts = new Map(
    graded.cases.flatMap((entry) => (entry.verdict ? [[entry.caseId, entry.verdict] as const] : []))
  )
  const details = new Map<string, string>()
  const cases = graded.grade.graded.cases.map((entry) => {
    const verdict = verdicts.get(entry.id)
    if (!entry.rubric || !verdict) return entry
    const rubricChecks = entry.rubric.checks.map((result) => {
      const check = checks.get(result.id)
      if (result.passed || !check) return result
      const detail = classroomFailureDetail(check, verdict, topology, pkg.classroom)
      if (!detail) return result
      details.set(caseRubricTestId(entry.id, result.kind, result.id), detail)
      return { ...result, detail }
    })
    return { ...entry, rubric: { ...entry.rubric, checks: rubricChecks } }
  })
  const tests = graded.grade.contract.tests.map((test) =>
    details.has(test.id) ? { ...test, detail: details.get(test.id) } : test
  )
  return {
    ...graded,
    grade: {
      ...graded.grade,
      graded: { ...graded.grade.graded, cases },
      contract: { ...graded.grade.contract, tests }
    }
  }
}

function gradeCompiledAttempt(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  runTopology: (topology: TopologyJSON) => SimulationOutput,
  justificationAnswers: readonly JustificationAnswer[] = [],
  failedPreChecks: readonly StructuralCheckResult[] = []
): GradedAttempt {
  const evaluated: StructuralEvaluation =
    pkg.structuralRules && pkg.structuralRules.length > 0
      ? evaluateStructuralRules(studentTopology, pkg.structuralRules)
      : { version: STRUCTURAL_RULES_VERSION, checks: [], passed: true }
  const structural: StructuralEvaluation =
    failedPreChecks.length > 0
      ? { ...evaluated, checks: [...failedPreChecks, ...evaluated.checks], passed: false }
      : evaluated

  if (!structural.passed) {
    const graded = buildSkippedGradedBatch(
      pkg,
      studentTopology,
      'Execution was skipped because topology requirements failed before simulation.'
    )
    return {
      grade: { structural, graded, contract: toHostContract(structural, graded) },
      cases: graded.cases.map((entry) => ({
        caseId: entry.id,
        executionStatus: entry.executionStatus
      }))
    }
  }

  // An experiment case is compiled against the learner's merged topology here;
  // a preset that cannot apply becomes that case's error (graded below).
  const experimentCases = new Map<string, PreparedExperimentCase>()
  const preparedCases: PreparedCase[] = pkg.suite.cases.map((testCase) => {
    const topology = mergeTopologyWithOverrides(studentTopology, {
      global: testCase.global,
      workload: deriveQuestionScaleWorkload(pkg, studentTopology, testCase.workload),
      faults: testCase.faults,
      invariants: testCase.invariants
    })
    if (!testCase.experiment) return { id: testCase.id, topology }
    const prepared = prepareExperimentCase(testCase.id, topology, testCase.experiment)
    experimentCases.set(testCase.id, prepared)
    return prepared.prepared
  })

  // Capture each run's raw output, keyed by the prepared topology object, so a
  // verdict + replay digest can be built per case without changing evaluateSuite
  // (and robust to a case that throws — it simply never enters the map).
  const outputByTopology = new Map<TopologyJSON, SimulationOutput>()
  const capturingRun = (topology: TopologyJSON): SimulationOutput => {
    const output = runTopology(topology)
    outputByTopology.set(topology, output)
    return output
  }

  const batch = evaluateSuite(preparedCases, capturingRun, pkg.suite.name)
  const { graded, experiments } = gradeExperimentCases(
    pkg,
    studentTopology,
    gradeQuestionBatch(pkg.rubric, studentTopology, batch),
    batch,
    preparedCases,
    experimentCases,
    outputByTopology
  )
  const constraints = evaluateQuestionConstraints(
    pkg.constraints,
    studentTopology,
    pkg.builderPolicy,
    scaffoldNodeIdsForPackage(pkg)
  )
  // Grade justifications first; a passed justification defends a `forbidUnjustified`
  // component via the injected SemanticContext (the anti-cargo-cult unblock).
  const justification = gradeJustificationsForPackage(pkg, studentTopology, justificationAnswers)
  const passedByJustifyId = new Map(
    (justification ?? []).map((result) => [result.promptId, result.outcome === 'passed'])
  )
  const runtimeCases = preparedCases.map((entry) => ({
    caseId: entry.id,
    output: 'topology' in entry ? (outputByTopology.get(entry.topology) ?? null) : null
  }))
  const semanticCtx: SemanticContext = {
    ...(justification ? { justificationPassed: (id: string) => passedByJustifyId.get(id) } : {}),
    runtimeCases
  }
  const semantic = evaluateSemanticCriteriaForPackage(pkg, studentTopology, semanticCtx)
  const budget = pkg.budget ? evaluateBudget(studentTopology, pkg.budget) : undefined
  const primaryCaseId = pkg.suite.cases[0]?.id
  const primaryVerdict =
    primaryCaseId === undefined
      ? undefined
      : batch.results.find(
          (result): result is Extract<(typeof batch.results)[number], { ok: true }> =>
            result.id === primaryCaseId && result.ok
        )?.verdict
  const baselineComparison =
    primaryCaseId && primaryVerdict
      ? evaluateBaselineComparison(pkg, primaryVerdict, primaryCaseId)
      : undefined
  const grade: AttemptGrade = {
    structural,
    ...(experiments.length > 0 ? { experiments } : {}),
    ...(constraints ? { constraints } : {}),
    ...(semantic ? { semantic } : {}),
    ...(justification ? { justification } : {}),
    ...(budget ? { budget } : {}),
    ...(baselineComparison ? { baselineComparison } : {}),
    graded,
    contract: toHostContract(
      structural,
      graded,
      constraints,
      semantic,
      justification,
      budget,
      baselineComparison
    )
  }

  const verdictByCaseId = new Map<string, SimulationVerdict>()
  for (const result of batch.results) {
    if (result.ok) {
      verdictByCaseId.set(result.id, result.verdict)
    }
  }
  const topologyByCaseId = new Map<string, TopologyJSON>()
  for (const entry of preparedCases) {
    if ('topology' in entry) {
      topologyByCaseId.set(entry.id, entry.topology)
    }
  }

  const cases: AttemptCaseRun[] = graded.cases.map((entry) => {
    const topology = topologyByCaseId.get(entry.id)
    const output = topology ? outputByTopology.get(topology) : undefined
    const verdict = verdictByCaseId.get(entry.id)
    const eventStream = output?.eventStream
    return {
      caseId: entry.id,
      executionStatus: entry.executionStatus,
      ...(verdict ? { verdict } : {}),
      ...(Array.isArray(eventStream) ? { replayDigest: buildReplayDigest(eventStream) } : {})
    }
  })

  return { grade, cases }
}

/** Compose experiment verdicts with the ordinary rubric results from the same run. */
function gradeExperimentCases(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  graded: GradedEvaluationBatch,
  batch: EvaluationBatch,
  preparedCases: readonly PreparedCase[],
  experimentCases: ReadonlyMap<string, PreparedExperimentCase>,
  outputByTopology: ReadonlyMap<TopologyJSON, SimulationOutput>
): { graded: GradedEvaluationBatch; experiments: QuestionExperimentCaseResult[] } {
  if (experimentCases.size === 0) return { graded, experiments: [] }
  const replacements = new Map<string, GradedCaseResult>()
  const experiments: QuestionExperimentCaseResult[] = []
  for (const testCase of pkg.suite.cases) {
    const prepared = experimentCases.get(testCase.id)
    if (!prepared || !testCase.experiment) continue
    const entry = preparedCases.find((candidate) => candidate.id === testCase.id)
    const output = entry && 'topology' in entry ? outputByTopology.get(entry.topology) : undefined
    const failed = batch.results.find(
      (result): result is Extract<EvaluationBatch['results'][number], { ok: false }> =>
        result.id === testCase.id && !result.ok
    )
    const baseGrade = graded.cases.find((candidate) => candidate.id === testCase.id)
    const { graded: caseGrade, result } = gradeExperimentCase({
      rubric: pkg.rubric,
      caseId: testCase.id,
      experiment: testCase.experiment,
      prepared,
      ...(output ? { output } : {}),
      ...(failed ? { runError: failed.error } : {}),
      topology: studentTopology,
      ...(baseGrade ? { baseGrade } : {})
    })
    replacements.set(testCase.id, caseGrade)
    experiments.push(result)
  }
  return { graded: applyExperimentCaseGrades(pkg.rubric, graded, replacements), experiments }
}

export function gradeAttempt(
  pkg: QuestionPackage,
  studentTopology: TopologyJSON,
  runTopology: (topology: TopologyJSON) => SimulationOutput,
  justificationAnswers: readonly JustificationAnswer[] = [],
  options: GradeAttemptOptions = {}
): AttemptGrade {
  return gradeAttemptWithArtifacts(pkg, studentTopology, runTopology, justificationAnswers, options)
    .grade
}
