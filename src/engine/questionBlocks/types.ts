import { z } from 'zod'
import type { ClassroomSettings } from '../classroom/types'
import type { QuestionType } from '../analysis/question'
import type { QuestionDomain, WorkloadCategory } from '../analysis/gradingCriteria'
import type { AuthoringNonFunctionalRequirement } from '../analysis/questionAuthoringNfr'
import type { AuthoringMetricRuleDraft } from '../analysis/questionAuthoringMetricRules'
import type { AuthoringRubricCheckDraft } from '../analysis/questionAuthoringRubricChecks'
import type { AuthoringSemanticRuleDraft } from '../analysis/questionAuthoringSemanticRules'
import type { AuthoringStructuralRuleDraft } from '../analysis/questionAuthoringStructuralRules'
import type { RoleGraph } from './graph'

/**
 * Lesson blocks: the deterministic unit a question is assembled from.
 *
 * A question is `skeleton + blocks + parameters + seed`. The skeleton tells the
 * story and seeds the graph with roles (for example `entry`); each block
 * rewrites the graph through those roles, contributes prompt text, grading
 * rows and coverage, declares the count decisions a learner makes, and names
 * the wrong designs its checks must catch. The builder solves every decision
 * with the simulator itself, so no answer is hand-computed.
 */

// ─── Recipe: the input an author (or the future block picker UI) writes ──────

export const QUESTION_RECIPE_ARTIFACT = 'dsds-question-recipe' as const
export const QUESTION_RECIPE_VERSION = '1.0' as const

const ParamValueSchema = z.union([z.number().finite(), z.string()])

export const QuestionRecipeSchema = z
  .object({
    artifact: z.literal(QUESTION_RECIPE_ARTIFACT),
    version: z.literal(QUESTION_RECIPE_VERSION),
    title: z.string().min(1),
    /** Defaults to an id derived from the title. */
    id: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    author: z.string().min(1).optional(),
    /** Fixes every timestamp in the output so the same recipe always builds the same bytes. */
    createdAt: z.string().datetime().optional(),
    difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'expert']).default('beginner'),
    estimatedTimeMinutes: z.number().int().positive().optional(),
    /** Which learner experiences the question must support. Architect is always built. */
    surfaces: z
      .array(z.enum(['architect', 'classroom']))
      .min(1)
      .default(['architect']),
    /** Simulation seed. Defaults to `<id>-v1`. */
    seed: z.string().min(1).optional(),
    skeleton: z
      .object({
        id: z.string().min(1),
        params: z.record(z.string(), ParamValueSchema).default({})
      })
      .strict(),
    blocks: z
      .array(
        z
          .object({
            id: z.string().min(1),
            params: z.record(z.string(), ParamValueSchema).default({})
          })
          .strict()
      )
      .min(1)
  })
  .strict()

export type QuestionRecipe = z.infer<typeof QuestionRecipeSchema>
export type RecipeSurface = QuestionRecipe['surfaces'][number]
export type ParamValue = z.infer<typeof ParamValueSchema>

// ─── Parameters and decisions ────────────────────────────────────────────────

export interface NumberParameterSpec {
  id: string
  kind: 'number'
  label: string
  description: string
  unit?: string
  min: number
  max: number
  /** Values must be a multiple of `step` when present (1 = integers). */
  step?: number
  default: number
}

export interface StringParameterSpec {
  id: string
  kind: 'string'
  label: string
  description: string
  default: string
}

export type ParameterSpec = NumberParameterSpec | StringParameterSpec

export type ResolvedParams = Record<string, ParamValue>

/**
 * A learner decision the builder solves: the smallest count in [min, max] for
 * which the reference design passes every obligation. Grading must be
 * monotonic in the count (more copies never fail a check fewer copies pass).
 */
export interface DecisionSpec {
  id: string
  label: string
  min: number
  max: number
}

export type DecisionValues = Record<string, number>

// ─── What a block contributes to the question ────────────────────────────────

/** Where a graded row sits in the grading budget (see grading-budget.md). */
export type RowTier = 'sanity' | 'carried-forward' | 'core'

export interface Tiered<Row> {
  tier: RowTier
  row: Row
}

export interface CoverageRequirement {
  id: string
  kind: 'requirement' | 'concept' | 'nfr'
  text: string
  status: 'graded' | 'covered' | 'explained'
  checks?: string[]
  reason?: string
}

export interface ScenarioInvariant {
  id: string
  description: string
  condition: string
}

/**
 * The single scenario every runtime block shares. Rubric checks are not bound
 * to a case, so every runtime check must hold in every case: blocks that need
 * different evidence modes cannot share one question.
 */
export interface WorkloadContribution {
  baseRps: number
  readPercent: number
  requestSizeBytes: number
  durationSeconds: number
  description: string
}

export interface AdvisoryExplanation {
  code: string
  path?: string
  reason: string
}

export interface BlockContribution {
  promptSentences: string[]
  functionalRequirements: string[]
  nonFunctionalRequirements: AuthoringNonFunctionalRequirement[]
  allowedNodeTypes: string[]
  /** Studio concept slugs for `setup.concepts`. */
  setupConcepts: string[]
  domains: QuestionDomain[]
  structuralRules: Tiered<AuthoringStructuralRuleDraft>[]
  semanticRules: Tiered<AuthoringSemanticRuleDraft>[]
  metricRules: Tiered<AuthoringMetricRuleDraft>[]
  rubricChecks: Tiered<AuthoringRubricCheckDraft>[]
  invariants: ScenarioInvariant[]
  workload?: WorkloadContribution
  requirements: CoverageRequirement[]
  /** Merged into `setup.classroom` when the recipe asks for the Classroom surface. */
  classroom?: ClassroomSettings
  advisoryExplanations?: AdvisoryExplanation[]
}

export interface BlockContext {
  params: ResolvedParams
  skeletonParams: ResolvedParams
}

/** A wrong design the block's checks must reject, for the intended reason. */
export interface NearMissSpec {
  id: string
  label: string
  misconception: string
  /** The core row that must be the one to catch it. */
  expectedObligationId: string
  /** Shift solved decisions, e.g. `{ servers: -1 }` for one copy too few. */
  decisionDelta?: DecisionValues
  /** Or rewrite the finished reference graph. */
  rewrite?: (graph: RoleGraph) => void
}

/** How the block's runtime evidence is produced. `static` blocks only add structure rules. */
export type BlockEvidence = 'static' | 'analytic' | 'discrete'

export interface LessonBlock {
  id: string
  title: string
  summary: string
  /** Stable ids from the system-design concept registry, e.g. `NET-05`. */
  conceptIds: string[]
  evidence: BlockEvidence
  surfaces: RecipeSurface[]
  questionType: QuestionType
  workloadCategory?: WorkloadCategory
  /** Graph roles that must exist before this block applies. */
  requiresRoles: string[]
  /** Graph roles this block adds for later blocks. */
  providesRoles: string[]
  parameters: ParameterSpec[]
  decisions: (ctx: BlockContext) => DecisionSpec[]
  contribute: (ctx: BlockContext) => BlockContribution
  /** Rewrite the graph for the given decision values. Must be deterministic. */
  build: (graph: RoleGraph, ctx: BlockContext, decisions: DecisionValues) => void
  nearMisses: (ctx: BlockContext) => NearMissSpec[]
}

export interface QuestionSkeleton {
  id: string
  title: string
  summary: string
  parameters: ParameterSpec[]
  providesRoles: string[]
  /** Opening paragraph(s) and the closing instruction around the blocks' sentences. */
  story: (params: ResolvedParams) => { opening: string[]; closing: string }
  seed: (graph: RoleGraph, params: ResolvedParams) => void
}

/** Raised for any recipe the builder refuses; `problems` lists every reason at once. */
export class QuestionRecipeError extends Error {
  readonly problems: string[]

  constructor(problems: string[]) {
    super(`The recipe cannot be built:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`)
    this.name = 'QuestionRecipeError'
    this.problems = problems
  }
}
