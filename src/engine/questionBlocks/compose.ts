import type { ClassroomSettings } from '../classroom/types'
import type { TopologyJSON, WorkloadProfile } from '../core/types'
import type { QuestionDomain } from '../analysis/gradingCriteria'
import type { QuestionSuiteCase } from '../analysis/question'
import {
  createQuestionAuthoringProject,
  type GamedTopologyDraft,
  type QuestionAuthoringProject
} from '../analysis/questionAuthoringProject'
import type { AuthoringScenarioDraft } from '../analysis/questionAuthoringScenario'
import { deriveQuestionIdFromTitle } from '../analysis/questionAuthoringDraft'
import { canonicalChecksum } from '../analysis/stableHash'
import { RoleGraph } from './graph'
import { LESSON_BLOCKS, QUESTION_SKELETONS } from './library'
import {
  QuestionRecipeError,
  QuestionRecipeSchema,
  type AdvisoryExplanation,
  type BlockContext,
  type BlockContribution,
  type BlockEvidence,
  type CoverageRequirement,
  type DecisionSpec,
  type DecisionValues,
  type LessonBlock,
  type NearMissSpec,
  type ParameterSpec,
  type QuestionRecipe,
  type QuestionSkeleton,
  type ResolvedParams,
  type RowTier,
  type Tiered,
  type WorkloadContribution
} from './types'

/** Mirrors grading-budget.md; the builder refuses a recipe outside it. */
export const GRADING_BUDGET = { sanityMax: 5, carriedForwardMax: 4, coreMax: 6, totalMax: 15 }

/** Fallback for every timestamp when the recipe does not fix one. */
const EPOCH = '2026-01-01T00:00:00.000Z'

export interface PlannedBlock {
  block: LessonBlock
  ctx: BlockContext
  contribution: BlockContribution
}

export interface BudgetTally {
  sanity: number
  carriedForward: number
  core: number
  total: number
}

export interface QuestionPlan {
  recipe: QuestionRecipe
  id: string
  seed: string
  createdAt: string
  skeleton: QuestionSkeleton
  skeletonParams: ResolvedParams
  blocks: PlannedBlock[]
  decisions: DecisionSpec[]
  nearMisses: NearMissSpec[]
  workload: WorkloadContribution
  evidence: Exclude<BlockEvidence, 'static'>
  tally: BudgetTally
  /** Row id to its budget tier, for the coverage map. */
  tiers: Map<string, RowTier>
}

/** Rows every question carries regardless of its blocks (budget sanity catalogue). */
const UNIVERSAL_SANITY = {
  structuralRules: [
    {
      tier: 'sanity' as const,
      row: {
        id: 'requires-single-source',
        description: 'Use exactly one traffic source.',
        kind: 'requires_single_source' as const
      }
    },
    {
      tier: 'sanity' as const,
      row: {
        id: 'requires-connected-design',
        description: 'Every node must be reachable (no orphans).',
        kind: 'requires_connected_graph' as const
      }
    }
  ]
}

// ─── Planning ────────────────────────────────────────────────────────────────

function resolveParams(
  specs: readonly ParameterSpec[],
  given: Record<string, string | number>,
  owner: string,
  problems: string[]
): ResolvedParams {
  const resolved: ResolvedParams = {}
  for (const key of Object.keys(given)) {
    if (!specs.some((spec) => spec.id === key)) {
      problems.push(
        `${owner}: unknown parameter "${key}". Known: ${specs.map((spec) => spec.id).join(', ') || 'none'}.`
      )
    }
  }
  for (const spec of specs) {
    const value = given[spec.id] ?? spec.default
    if (spec.kind === 'string') {
      if (typeof value !== 'string' || value.trim().length === 0) {
        problems.push(`${owner}: parameter "${spec.id}" must be a non-empty string.`)
        continue
      }
      resolved[spec.id] = value
      continue
    }
    if (typeof value !== 'number') {
      problems.push(`${owner}: parameter "${spec.id}" must be a number.`)
      continue
    }
    if (value < spec.min || value > spec.max) {
      problems.push(
        `${owner}: parameter "${spec.id}" is ${value}; allowed range is ${spec.min} to ${spec.max}${spec.unit ? ` ${spec.unit}` : ''}.`
      )
      continue
    }
    if (
      spec.step !== undefined &&
      Math.abs(value / spec.step - Math.round(value / spec.step)) > 1e-9
    ) {
      problems.push(`${owner}: parameter "${spec.id}" must be a multiple of ${spec.step}.`)
      continue
    }
    resolved[spec.id] = value
  }
  return resolved
}

function allRows(
  contribution: Pick<
    BlockContribution,
    'structuralRules' | 'semanticRules' | 'metricRules' | 'rubricChecks'
  >
): Tiered<{ id: string }>[] {
  return [
    ...contribution.structuralRules,
    ...contribution.semanticRules,
    ...contribution.metricRules,
    ...contribution.rubricChecks
  ]
}

/**
 * Validates a recipe and resolves everything that does not need the simulator:
 * parameters, role order, evidence compatibility, row ids and the grading
 * budget. Every problem is reported at once.
 */
export interface BlockCatalog {
  skeletons: readonly QuestionSkeleton[]
  blocks: readonly LessonBlock[]
}

export const DEFAULT_BLOCK_CATALOG: BlockCatalog = {
  skeletons: QUESTION_SKELETONS,
  blocks: LESSON_BLOCKS
}

export function planQuestion(
  input: unknown,
  catalog: BlockCatalog = DEFAULT_BLOCK_CATALOG
): QuestionPlan {
  const parsed = QuestionRecipeSchema.safeParse(input)
  if (!parsed.success) {
    throw new QuestionRecipeError(
      parsed.error.issues.map(
        (issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'recipe'}: ${issue.message}`
      )
    )
  }
  const recipe = parsed.data
  const problems: string[] = []
  const id = recipe.id ?? deriveQuestionIdFromTitle(recipe.title)

  const skeleton = catalog.skeletons.find((candidate) => candidate.id === recipe.skeleton.id)
  if (!skeleton) {
    throw new QuestionRecipeError([`Unknown skeleton "${recipe.skeleton.id}".`])
  }
  const skeletonParams = resolveParams(
    skeleton.parameters,
    recipe.skeleton.params,
    `skeleton ${skeleton.id}`,
    problems
  )

  const roles = new Set(skeleton.providesRoles)
  const planned: PlannedBlock[] = []
  const seenBlocks = new Set<string>()
  for (const [index, entry] of recipe.blocks.entries()) {
    const block = catalog.blocks.find((candidate) => candidate.id === entry.id)
    if (!block) {
      problems.push(`blocks[${index}]: unknown block "${entry.id}".`)
      continue
    }
    if (seenBlocks.has(block.id)) {
      problems.push(`blocks[${index}]: block "${block.id}" is listed twice.`)
      continue
    }
    seenBlocks.add(block.id)
    for (const surface of recipe.surfaces) {
      if (!block.surfaces.includes(surface)) {
        problems.push(`Block "${block.id}" does not support the ${surface} surface.`)
      }
    }
    for (const role of block.requiresRoles) {
      if (!roles.has(role)) {
        problems.push(
          `Block "${block.id}" needs a "${role}" role; put it after a block or skeleton that provides one.`
        )
      }
    }
    block.providesRoles.forEach((role) => roles.add(role))
    const params = resolveParams(block.parameters, entry.params, `block ${block.id}`, problems)
    planned.push({ block, ctx: { params, skeletonParams }, contribution: undefined as never })
  }
  if (problems.length > 0) throw new QuestionRecipeError(problems)

  for (const entry of planned) entry.contribution = entry.block.contribute(entry.ctx)

  // One evidence mode per question: rubric checks run against every case.
  const runtime = planned.filter((entry) => entry.block.evidence !== 'static')
  const modes = [...new Set(runtime.map((entry) => entry.block.evidence))]
  if (modes.length > 1) {
    problems.push(
      `Blocks need different evidence modes (${runtime.map((entry) => `${entry.block.id}: ${entry.block.evidence}`).join(', ')}); every runtime check runs on every case, so they cannot share one question. Split them into separate questions.`
    )
  }
  const workloads = planned.filter((entry) => entry.contribution.workload)
  if (workloads.length === 0) {
    problems.push('No block defines a workload; add at least one runtime block.')
  } else if (workloads.length > 1) {
    problems.push(
      `Only one block may define the workload; ${workloads.map((entry) => entry.block.id).join(' and ')} both do.`
    )
  }

  const tiers = new Map<string, RowTier>()
  const rows = [
    ...allRows({ ...UNIVERSAL_SANITY, semanticRules: [], metricRules: [], rubricChecks: [] }),
    ...planned.flatMap((entry) => allRows(entry.contribution))
  ]
  for (const { tier, row } of rows) {
    if (tiers.has(row.id)) problems.push(`Two blocks define a grading row with id "${row.id}".`)
    tiers.set(row.id, tier)
  }
  const tally: BudgetTally = { sanity: 0, carriedForward: 0, core: 0, total: 0 }
  for (const tier of tiers.values()) {
    if (tier === 'sanity') tally.sanity += 1
    else if (tier === 'carried-forward') tally.carriedForward += 1
    else tally.core += 1
    tally.total += 1
  }
  if (tally.sanity > GRADING_BUDGET.sanityMax) {
    problems.push(`Sanity rows: ${tally.sanity} of ${GRADING_BUDGET.sanityMax} allowed.`)
  }
  if (tally.carriedForward > GRADING_BUDGET.carriedForwardMax) {
    problems.push(
      `Carried-forward rows: ${tally.carriedForward} of ${GRADING_BUDGET.carriedForwardMax} allowed.`
    )
  }
  if (tally.core > GRADING_BUDGET.coreMax) {
    problems.push(
      `Core checks: ${tally.core} of ${GRADING_BUDGET.coreMax} allowed. Remove a block.`
    )
  }
  if (tally.total > GRADING_BUDGET.totalMax) {
    problems.push(`Grading rows: ${tally.total} of ${GRADING_BUDGET.totalMax} allowed.`)
  }

  const decisions = planned.flatMap((entry) => entry.block.decisions(entry.ctx))
  const decisionIds = new Set<string>()
  for (const decision of decisions) {
    if (decisionIds.has(decision.id)) problems.push(`Two blocks define decision "${decision.id}".`)
    decisionIds.add(decision.id)
  }
  const nearMisses = planned.flatMap((entry) => entry.block.nearMisses(entry.ctx))
  if (nearMisses.length === 0) problems.push('No block defines a near miss.')
  for (const nearMiss of nearMisses) {
    if (tiers.get(nearMiss.expectedObligationId) !== 'core') {
      problems.push(
        `Near miss "${nearMiss.id}" must be caught by a core check, not "${nearMiss.expectedObligationId}".`
      )
    }
    for (const decisionId of Object.keys(nearMiss.decisionDelta ?? {})) {
      if (!decisionIds.has(decisionId)) {
        problems.push(`Near miss "${nearMiss.id}" shifts unknown decision "${decisionId}".`)
      }
    }
  }
  const requirementIds = new Set<string>()
  for (const requirement of planned.flatMap((entry) => entry.contribution.requirements)) {
    if (requirementIds.has(requirement.id)) {
      problems.push(`Two blocks define coverage requirement "${requirement.id}".`)
    }
    requirementIds.add(requirement.id)
  }
  if (problems.length > 0) throw new QuestionRecipeError(problems)

  return {
    recipe,
    id,
    seed: recipe.seed ?? `${id}-v1`,
    createdAt: recipe.createdAt ?? EPOCH,
    skeleton,
    skeletonParams,
    blocks: planned,
    decisions,
    nearMisses,
    workload: workloads[0].contribution.workload!,
    evidence: (modes[0] ?? 'analytic') as Exclude<BlockEvidence, 'static'>,
    tally,
    tiers
  }
}

// ─── Topology ────────────────────────────────────────────────────────────────

function requestDistribution(
  workload: WorkloadContribution,
  includeEmptyWrites: boolean
): NonNullable<WorkloadProfile['requestDistribution']> {
  const read = workload.readPercent / 100
  const write = 1 - read
  return [
    ...(read > 0 ? [{ type: 'read', weight: read, sizeBytes: workload.requestSizeBytes }] : []),
    ...(write > 0 || includeEmptyWrites
      ? [{ type: 'write', weight: write, sizeBytes: workload.requestSizeBytes }]
      : [])
  ]
}

/** The graph for one set of decision values, optionally rewritten into a near miss. */
export function buildQuestionTopology(
  plan: QuestionPlan,
  decisions: DecisionValues,
  rewrite?: (graph: RoleGraph) => void
): TopologyJSON {
  const graph = new RoleGraph()
  plan.skeleton.seed(graph, plan.skeletonParams)
  const [entry] = graph.withRole('entry')
  for (const { block, ctx } of plan.blocks) block.build(graph, ctx, decisions)
  rewrite?.(graph)
  return graph.toTopology({
    id: `${plan.id}-solution`,
    name: `${plan.recipe.title} — Reference Solution`,
    global: {
      simulationDuration: plan.workload.durationSeconds * 1000,
      warmupDuration: 0,
      seed: plan.seed,
      timeResolution: 'microsecond',
      defaultTimeout: 30000,
      traceSampleRate: 0.01
    },
    workload: {
      sourceNodeId: entry,
      pattern: 'constant',
      baseRps: plan.workload.baseRps,
      requestDistribution: requestDistribution(plan.workload, false)
    }
  })
}

// ─── Studio project ──────────────────────────────────────────────────────────

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function mergeClassroom(parts: readonly ClassroomSettings[]): ClassroomSettings {
  const merged: ClassroomSettings = {}
  for (const part of parts) {
    if (part.givens) merged.givens = { ...merged.givens, ...part.givens }
    if (part.targets) {
      const targets = { ...merged.targets }
      for (const [key, value] of Object.entries(part.targets) as [
        keyof NonNullable<ClassroomSettings['targets']>,
        number
      ][]) {
        const current = targets[key]
        targets[key] = current === undefined ? value : Math.min(current, value)
      }
      merged.targets = targets
    }
    if (part.objectives) merged.objectives = [...(merged.objectives ?? []), ...part.objectives]
    if (part.controls) merged.controls = [...(merged.controls ?? []), ...part.controls]
    if (part.checks) merged.checks = [...(merged.checks ?? []), ...part.checks]
    if (part.designChecks) merged.designChecks = true
  }
  return merged
}

function scenario(plan: QuestionPlan): AuthoringScenarioDraft {
  const { workload } = plan
  return {
    id: 'baseline',
    description: workload.description,
    seed: plan.seed,
    pattern: 'constant',
    durationSeconds: workload.durationSeconds,
    warmupSeconds: 0,
    baseRps: workload.baseRps,
    readPercent: workload.readPercent,
    requestSizeBytes: workload.requestSizeBytes,
    sourceNodeId: '',
    burstRps: 2500,
    burstDurationSeconds: 10,
    normalDurationSeconds: 20,
    spikeTimeSeconds: 20,
    spikeRps: 5000,
    spikeDurationSeconds: 10,
    sawtoothPeakRps: 3000,
    rampDurationSeconds: 20,
    diurnalPeakMultiplier: 2,
    keyspaceField: '',
    keyspaceSize: null,
    keyspaceSkew: null,
    faults: [],
    invariants: plan.blocks.flatMap((entry) => entry.contribution.invariants)
  }
}

function dryRunCase(plan: QuestionPlan): QuestionSuiteCase {
  return {
    id: 'public-dry-run',
    description:
      'Try the public workload before submitting; hidden grading thresholds are evaluated separately.',
    global: {
      simulationDuration: plan.workload.durationSeconds * 1000,
      seed: plan.seed,
      warmupDuration: 0
    },
    workload: {
      pattern: 'constant',
      baseRps: plan.workload.baseRps,
      requestDistribution: requestDistribution(plan.workload, true)
    }
  } as QuestionSuiteCase
}

export function buildQuestionProject(
  plan: QuestionPlan,
  reference: TopologyJSON,
  gamed: GamedTopologyDraft[]
): QuestionAuthoringProject {
  const contributions = plan.blocks.map((entry) => entry.contribution)
  const story = plan.skeleton.story(plan.skeletonParams)
  const runtimeBlock = plan.blocks.find((entry) => entry.block.evidence !== 'static')!.block
  const classroom = plan.recipe.surfaces.includes('classroom')
    ? mergeClassroom(contributions.flatMap((part) => (part.classroom ? [part.classroom] : [])))
    : undefined

  const project = createQuestionAuthoringProject({
    projectId: canonicalChecksum({ recipe: plan.recipe }),
    updatedAt: plan.createdAt,
    createdAt: plan.createdAt,
    title: plan.recipe.title,
    description: plan.blocks.map((entry) => entry.block.summary).join(' '),
    ...(plan.recipe.author ? { author: plan.recipe.author } : {}),
    setup: {
      difficulty: plan.recipe.difficulty,
      type: runtimeBlock.questionType,
      entryFormat: 'blank-canvas',
      domains: unique<QuestionDomain>(contributions.flatMap((part) => part.domains)),
      concepts: unique(contributions.flatMap((part) => part.setupConcepts)),
      ...(runtimeBlock.workloadCategory ? { workloadCategory: runtimeBlock.workloadCategory } : {}),
      estimatedTimeMinutes: plan.recipe.estimatedTimeMinutes ?? 10 * plan.blocks.length,
      passThreshold: 1,
      suiteVisibleToStudent: false,
      constraints: {
        allowedNodeTypes: unique(contributions.flatMap((part) => part.allowedNodeTypes)),
        canModifyScaffold: true,
        canRemoveScaffoldNodes: true
      },
      ...(classroom ? { classroom } : {})
    },
    problemStatement: [
      ...story.opening,
      ...contributions.flatMap((part) => part.promptSentences),
      story.closing
    ].join('\n\n'),
    scale: { peakRps: plan.workload.baseRps, readWriteRatio: plan.workload.readPercent },
    functionalRequirements: contributions
      .flatMap((part) => part.functionalRequirements)
      .map((text, index) => ({ id: `fr-${index + 1}`, text })),
    nonFunctionalRequirements: contributions.flatMap((part) => part.nonFunctionalRequirements),
    dryRunCase: dryRunCase(plan),
    scenarios: [scenario(plan)],
    structuralRules: [
      ...UNIVERSAL_SANITY.structuralRules,
      ...contributions.flatMap((part) => part.structuralRules)
    ].map((entry) => entry.row),
    semanticRules: contributions.flatMap((part) => part.semanticRules).map((entry) => entry.row),
    metricRules: contributions.flatMap((part) => part.metricRules).map((entry) => entry.row),
    rubricChecks: contributions.flatMap((part) => part.rubricChecks).map((entry) => entry.row),
    referenceTopology: reference,
    gamedTopologies: gamed,
    activeStage: 'export'
  })
  return project
}

// ─── Coverage ────────────────────────────────────────────────────────────────

export interface QuestionCoverage {
  artifact: 'simulator-question-coverage'
  version: '1.0'
  questionId: string
  source: { document: string; section: string }
  requirements: CoverageRequirement[]
  sanity: string[]
  carriedForward: string[]
  advisories: AdvisoryExplanation[]
}

export function buildQuestionCoverage(plan: QuestionPlan): QuestionCoverage {
  const byTier = (tier: RowTier): string[] =>
    [...plan.tiers.entries()].filter(([, value]) => value === tier).map(([id]) => id)
  return {
    artifact: 'simulator-question-coverage',
    version: '1.0',
    questionId: plan.id,
    source: {
      document: 'Question recipe',
      section: `${plan.recipe.title} (${plan.skeleton.id}: ${plan.blocks.map((entry) => entry.block.id).join(', ')})`
    },
    requirements: plan.blocks.flatMap((entry) => entry.contribution.requirements),
    sanity: byTier('sanity'),
    carriedForward: byTier('carried-forward'),
    advisories: plan.blocks.flatMap((entry) => entry.contribution.advisoryExplanations ?? [])
  }
}
