import type { TopologyJSON } from '../core/types'
import { resolveEvaluationMode, runSimulation } from '../runSimulation'
import { gradeAttempt, type QuestionPackage } from '../analysis/question'
import { compileQuestionAuthoringPreview } from '../analysis/questionAuthoringCompiler'
import {
  updateQuestionAuthoringVerification,
  type GamedTopologyDraft,
  type QuestionAuthoringProject
} from '../analysis/questionAuthoringProject'
import {
  runQuestionAuthoringVerification,
  type QuestionAuthoringVerificationReport
} from '../analysis/questionAuthoringVerification'
import {
  buildQuestionCoverage,
  buildQuestionProject,
  buildQuestionTopology,
  planQuestion,
  type BlockCatalog,
  type BudgetTally,
  type QuestionCoverage,
  type QuestionPlan
} from './compose'
import { QuestionRecipeError, type DecisionValues } from './types'

/**
 * The grader routes each run to the discrete or analytic engine from the design
 * itself, so a fleet's size can flip the engine. Refuse a recipe where the
 * smallest or largest design would be graded by a different engine than the
 * blocks' evidence model assumes.
 */
function assertEvidenceMode(plan: QuestionPlan): void {
  const extremes: Array<[string, DecisionValues]> = [
    ['smallest', Object.fromEntries(plan.decisions.map((d) => [d.id, d.min]))],
    ['largest', Object.fromEntries(plan.decisions.map((d) => [d.id, d.max]))]
  ]
  const problems = extremes.flatMap(([name, values]) => {
    const mode = resolveEvaluationMode(buildQuestionTopology(plan, values))
    return mode === plan.evidence
      ? []
      : [
          `The ${name} design would be graded by the ${mode} engine, but the blocks assume ${plan.evidence} evidence. Change the traffic parameters.`
        ]
  })
  if (problems.length > 0) throw new QuestionRecipeError(problems)
}

export interface SolvedDecision {
  id: string
  label: string
  value: number
}

export interface NearMissOutcome {
  id: string
  label: string
  expectedObligationId: string
  /** Rejected by its intended check (Architect grading). */
  caught: boolean
  failedObligations: string[]
  /** Classroom grading, when the recipe asks for that surface. */
  classroomFailed?: boolean
}

export interface StudioAdvisory {
  code: string
  path?: string
  message: string
  explained: boolean
}

export interface BuiltQuestion {
  slug: string
  project: QuestionAuthoringProject
  questionPackage: QuestionPackage
  solution: TopologyJSON
  coverage: QuestionCoverage
  decisions: SolvedDecision[]
  nearMisses: NearMissOutcome[]
  /** Present when the recipe asks for the Classroom surface. */
  classroomReferencePassed?: boolean
  tally: BudgetTally
  advisories: StudioAdvisory[]
  /** Simulator runs spent solving decisions. */
  solverRuns: number
  ready: boolean
  /** Why the question is not ready; empty when it is. */
  blockers: string[]
}

export interface BuildQuestionOptions {
  onProgress?: (message: string) => void
  /** Defaults to the built-in skeletons and blocks. */
  catalog?: BlockCatalog
}

function compileOrThrow(project: QuestionAuthoringProject): {
  questionPackage: QuestionPackage
  diagnostics: { code: string; path?: string; message: string }[]
} {
  const preview = compileQuestionAuthoringPreview(project)
  if (preview.status !== 'ready') {
    throw new Error(
      `Question Studio compile blocked: ${preview.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ')}`
    )
  }
  return { questionPackage: preview.questionPackage, diagnostics: preview.diagnostics }
}

function referencePasses(pkg: QuestionPackage, topology: TopologyJSON): boolean {
  return runQuestionAuthoringVerification(pkg, {
    reference: { id: 'probe', label: 'Probe', topology },
    gamed: []
  }).reference.overallPassed
}

function classroomPasses(pkg: QuestionPackage, topology: TopologyJSON): boolean {
  return gradeAttempt(pkg, topology, (candidate) => runSimulation(candidate), [], {
    abstraction: 'classroom'
  }).contract.allPassed
}

/**
 * Finds the smallest value of every decision for which the reference passes.
 * Starts from every decision at its maximum, then binary-searches one decision
 * at a time while the others stay fixed, repeating until nothing moves
 * (coordinate descent). Grading is assumed monotonic in each count.
 */
function solveDecisions(
  plan: QuestionPlan,
  pkg: QuestionPackage,
  onProgress: (message: string) => void
): { values: DecisionValues | null; runs: number } {
  let runs = 0
  const passes = (values: DecisionValues): boolean => {
    runs += 1
    return referencePasses(pkg, buildQuestionTopology(plan, values))
  }
  const values: DecisionValues = Object.fromEntries(
    plan.decisions.map((decision) => [decision.id, decision.max])
  )
  if (!passes(values)) return { values: null, runs }

  for (let round = 0; round < 4; round += 1) {
    let moved = false
    for (const decision of plan.decisions) {
      let low = decision.min
      let high = values[decision.id]
      while (low < high) {
        const middle = Math.floor((low + high) / 2)
        if (passes({ ...values, [decision.id]: middle })) high = middle
        else low = middle + 1
      }
      if (high !== values[decision.id]) moved = true
      values[decision.id] = high
    }
    if (!moved) break
  }
  for (const decision of plan.decisions) onProgress(`  ${decision.label}: ${values[decision.id]}`)
  return { values, runs }
}

/**
 * Builds a verified question from a recipe: plan, solve every decision with the
 * simulator, generate the near misses, compile through the Question Studio
 * compiler and record the discrimination proof. Same recipe, same bytes.
 */
export function buildQuestionFromRecipe(
  recipe: unknown,
  options: BuildQuestionOptions = {}
): BuiltQuestion {
  const onProgress = options.onProgress ?? ((): void => {})
  const plan = planQuestion(recipe, options.catalog)
  assertEvidenceMode(plan)
  const blockers: string[] = []

  onProgress(`Planned ${plan.id}: ${plan.blocks.map((entry) => entry.block.id).join(', ')}`)
  const maxValues = Object.fromEntries(plan.decisions.map((d) => [d.id, d.max]))
  const draft = buildQuestionProject(plan, buildQuestionTopology(plan, maxValues), [])
  const { questionPackage: draftPackage } = compileOrThrow(draft)

  onProgress('Solving decisions with the simulator')
  const solved = solveDecisions(plan, draftPackage, onProgress)
  const values = solved.values ?? maxValues
  if (!solved.values) {
    blockers.push(
      'The reference fails even with every decision at its maximum; the parameters may be unreachable.'
    )
  }
  const reference = buildQuestionTopology(plan, values)

  const gamed: GamedTopologyDraft[] = []
  for (const nearMiss of plan.nearMisses) {
    const shifted = { ...values }
    let valid = true
    for (const [id, delta] of Object.entries(nearMiss.decisionDelta ?? {})) {
      const decision = plan.decisions.find((candidate) => candidate.id === id)!
      shifted[id] = values[id] + delta
      if (shifted[id] < decision.min || shifted[id] > decision.max) valid = false
    }
    if (!valid) {
      blockers.push(
        `Near miss "${nearMiss.label}" falls outside its decision range at the solved answer; widen the parameters.`
      )
      continue
    }
    gamed.push({
      id: nearMiss.id,
      label: nearMiss.label,
      misconception: nearMiss.misconception,
      expectedObligationId: nearMiss.expectedObligationId,
      topology: buildQuestionTopology(plan, shifted, nearMiss.rewrite)
    })
  }

  let project = buildQuestionProject(plan, reference, gamed)
  const { questionPackage, diagnostics } = compileOrThrow(project)
  const coverage = buildQuestionCoverage(plan)
  const advisories: StudioAdvisory[] = diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    ...(diagnostic.path ? { path: diagnostic.path } : {}),
    message: diagnostic.message,
    explained: coverage.advisories.some(
      (entry) =>
        entry.code === diagnostic.code &&
        (entry.path === undefined || entry.path === diagnostic.path)
    )
  }))
  for (const advisory of advisories.filter((entry) => !entry.explained)) {
    blockers.push(
      `Studio advisory ${advisory.code} is not explained by any block: ${advisory.message}`
    )
  }

  onProgress('Verifying the reference and every near miss')
  const verification: QuestionAuthoringVerificationReport = runQuestionAuthoringVerification(
    questionPackage,
    {
      reference: { id: 'reference', label: 'Reference', topology: reference },
      gamed: gamed.map((design) => ({
        id: design.id,
        label: design.label,
        topology: design.topology!,
        misconception: design.misconception,
        ...(design.expectedObligationId
          ? { expectedObligationId: design.expectedObligationId }
          : {})
      }))
    }
  )
  blockers.push(...verification.blockers)
  project = updateQuestionAuthoringVerification(
    project,
    {
      signature: verification.signature,
      ready: verification.ready,
      blockers: verification.blockers,
      generatedAt: plan.createdAt
    },
    plan.createdAt
  )

  const nearMisses: NearMissOutcome[] = verification.gamed.map((result) => ({
    id: result.id,
    label: result.label,
    expectedObligationId: result.expectedObligationId ?? '',
    caught: !result.overallPassed && result.expectedDiscriminator !== 'missed',
    failedObligations: result.obligations.filter((o) => !o.passed).map((o) => o.id)
  }))

  let classroomReferencePassed: boolean | undefined
  if (plan.recipe.surfaces.includes('classroom')) {
    onProgress('Checking the Classroom surface')
    classroomReferencePassed = classroomPasses(questionPackage, reference)
    if (!classroomReferencePassed) blockers.push('The reference fails Classroom grading.')
    for (const outcome of nearMisses) {
      const design = gamed.find((candidate) => candidate.id === outcome.id)!
      outcome.classroomFailed = !classroomPasses(questionPackage, design.topology!)
      if (!outcome.classroomFailed) {
        blockers.push(`Near miss "${outcome.label}" passes Classroom grading.`)
      }
    }
  }

  return {
    slug: plan.id,
    project,
    questionPackage,
    solution: reference,
    coverage,
    decisions: plan.decisions.map((decision) => ({
      id: decision.id,
      label: decision.label,
      value: values[decision.id]
    })),
    nearMisses,
    ...(classroomReferencePassed !== undefined ? { classroomReferencePassed } : {}),
    tally: plan.tally,
    advisories,
    solverRuns: solved.runs,
    ready: blockers.length === 0,
    blockers
  }
}
