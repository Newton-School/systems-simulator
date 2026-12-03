import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { auditSimulatorQuestion } from '../../../scripts/audit-simulator-question'
import { writeBuiltQuestion } from '../../cli/commands/buildQuestion'
import { buildQuestionFromRecipe } from './build'
import { DEFAULT_BLOCK_CATALOG, planQuestion, type BlockCatalog } from './compose'
import { scaleBehindLoadBalancerBlock } from './library/scaleBehindLoadBalancer'
import { QuestionRecipeError, type LessonBlock } from './types'

const QUICKCART_RECIPE = JSON.parse(
  readFileSync(resolve(__dirname, 'examples/quickcart-flash-sale.recipe.json'), 'utf8')
) as Record<string, unknown>

const TEMP_DIRS: string[] = []
afterAll(() => TEMP_DIRS.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function recipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...structuredClone(QUICKCART_RECIPE), ...overrides }
}

function lbBlock(params: Record<string, number>): Record<string, unknown> {
  return { id: 'scale-behind-load-balancer', params }
}

function planProblems(input: unknown, catalog?: BlockCatalog): string[] {
  try {
    planQuestion(input, catalog)
  } catch (error) {
    if (error instanceof QuestionRecipeError) return error.problems
    throw error
  }
  return []
}

describe('buildQuestionFromRecipe: QuickCart', () => {
  const built = buildQuestionFromRecipe(QUICKCART_RECIPE)

  it('solves the server count with the simulator and proves the near miss', () => {
    expect(built.blockers).toEqual([])
    expect(built.ready).toBe(true)
    expect(built.decisions).toEqual([
      { id: 'servers', label: 'Number of server copies', value: 13 }
    ])
    expect(built.nearMisses).toEqual([
      expect.objectContaining({
        id: 'one-server-short',
        caught: true,
        failedObligations: ['within-headroom'],
        classroomFailed: true
      })
    ])
    expect(built.classroomReferencePassed).toBe(true)
    expect(built.tally).toEqual({ sanity: 3, carriedForward: 0, core: 3, total: 6 })
  })

  it('builds the same bytes every time', () => {
    expect(JSON.stringify(buildQuestionFromRecipe(QUICKCART_RECIPE))).toBe(JSON.stringify(built))
  })

  it('writes files the repository audit accepts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'question-blocks-'))
    TEMP_DIRS.push(dir)
    writeBuiltQuestion(built, dir)
    const audit = auditSimulatorQuestion(dir, built.slug)
    expect(audit.findings).toEqual([])
    expect(audit.passed).toBe(true)
    expect(audit.tally).toEqual(built.tally)
  })
})

describe('buildQuestionFromRecipe: QuickCart plus API gateway', () => {
  const GATEWAY_RECIPE = JSON.parse(
    readFileSync(resolve(__dirname, 'examples/quickcart-gateway.recipe.json'), 'utf8')
  ) as { blocks: unknown[] } & Record<string, unknown>
  const built = buildQuestionFromRecipe(GATEWAY_RECIPE)

  it('combines two blocks into one verified question', () => {
    expect(built.blockers).toEqual([])
    expect(built.decisions[0].value).toBe(13)
    expect(built.nearMisses.map((nearMiss) => [nearMiss.id, nearMiss.failedObligations])).toEqual([
      ['gateway-bypass', ['gateway-single-entry']],
      ['one-server-short', ['within-headroom']]
    ])
    expect(built.tally).toEqual({ sanity: 3, carriedForward: 0, core: 4, total: 7 })
    expect(built.advisories).toEqual([
      expect.objectContaining({ code: 'guardedPath.readWriteMix', explained: true })
    ])
  })

  it('puts the gateway in front of the load balancer whatever the block order', () => {
    const reversed = buildQuestionFromRecipe({
      ...GATEWAY_RECIPE,
      blocks: [...GATEWAY_RECIPE.blocks].reverse()
    })
    expect(reversed.ready).toBe(true)
    const edgeIds = (question: typeof built): string[] =>
      question.solution.edges.map((edge) => edge.id).sort()
    expect(edgeIds(reversed)).toEqual(edgeIds(built))
    expect(built.solution.edges.slice(0, 2).map((edge) => edge.id)).toEqual([
      'src-to-gateway',
      'gateway-to-lb'
    ])
  })

  it('passes the repository audit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'question-blocks-'))
    TEMP_DIRS.push(dir)
    writeBuiltQuestion(built, dir)
    expect(auditSimulatorQuestion(dir, built.slug).findings).toEqual([])
  })

  it('refuses Classroom, whose path check needs direct edges', () => {
    expect(planProblems({ ...GATEWAY_RECIPE, surfaces: ['architect', 'classroom'] })).toEqual([
      'Block "api-gateway-entry" does not support the classroom surface.'
    ])
  })
})

describe('buildQuestionFromRecipe: solver', () => {
  it.each([
    { peakRps: 450_000, serverCapacityRps: 50_000, maxUtilizationPercent: 75 },
    { peakRps: 1_000_000, serverCapacityRps: 125_000, maxUtilizationPercent: 80 },
    { peakRps: 30_000, serverCapacityRps: 4_000, maxUtilizationPercent: 60 },
    { peakRps: 2_000_000, serverCapacityRps: 100_000, maxUtilizationPercent: 95 }
  ])('finds the napkin answer for %o', (params) => {
    const built = buildQuestionFromRecipe(
      recipe({ surfaces: ['architect'], blocks: [lbBlock(params)] })
    )
    const napkin = Math.ceil(
      params.peakRps / (params.serverCapacityRps * (params.maxUtilizationPercent / 100))
    )
    expect(built.blockers).toEqual([])
    expect(built.decisions[0].value).toBe(napkin)
    expect(built.nearMisses.every((nearMiss) => nearMiss.caught)).toBe(true)
  })
})

describe('buildQuestionFromRecipe: not ready', () => {
  it('reports a question whose answer leaves no wrong design to catch', () => {
    const built = buildQuestionFromRecipe(
      recipe({
        surfaces: ['architect'],
        blocks: [lbBlock({ peakRps: 10_000, serverCapacityRps: 100_000 })]
      })
    )
    expect(built.decisions[0].value).toBe(1)
    expect(built.ready).toBe(false)
    expect(built.blockers[0]).toBe(
      'Near miss "One server too few" falls outside its decision range at the solved answer; widen the parameters.'
    )
  })
})

describe('buildQuestionFromRecipe: evidence guard', () => {
  it('refuses blocks the grader would run on a different engine', () => {
    const catalog: BlockCatalog = {
      skeletons: DEFAULT_BLOCK_CATALOG.skeletons,
      blocks: [{ ...scaleBehindLoadBalancerBlock, evidence: 'discrete' }]
    }
    expect(() => buildQuestionFromRecipe(QUICKCART_RECIPE, { catalog })).toThrow(
      /smallest design would be graded by the analytic engine, but the blocks assume discrete/
    )
  })
})

describe('planQuestion: refusals', () => {
  it('reports every bad parameter at once', () => {
    const problems = planProblems(
      recipe({
        blocks: [lbBlock({ peakRps: 50, serverCapacityRps: 100_050, typo: 1 })]
      })
    )
    expect(problems).toEqual([
      expect.stringContaining('unknown parameter "typo"'),
      expect.stringContaining('"peakRps" is 50; allowed range is 10000 to 10000000'),
      expect.stringContaining('"serverCapacityRps" must be a multiple of 100')
    ])
  })

  it('rejects unknown blocks and skeletons', () => {
    expect(planProblems(recipe({ blocks: [{ id: 'nope', params: {} }] }))).toEqual([
      'blocks[0]: unknown block "nope".'
    ])
    expect(planProblems(recipe({ skeleton: { id: 'nope', params: {} } }))).toEqual([
      'Unknown skeleton "nope".'
    ])
  })

  it('rejects a recipe that is not a recipe', () => {
    expect(planProblems({ title: 'x' })[0]).toMatch(/^artifact:/)
  })

  const fake = (overrides: Partial<LessonBlock>): LessonBlock => ({
    ...scaleBehindLoadBalancerBlock,
    id: 'fake',
    providesRoles: [],
    decisions: () => [],
    nearMisses: () => [],
    contribute: (ctx) => ({
      ...scaleBehindLoadBalancerBlock.contribute(ctx),
      workload: undefined,
      semanticRules: [],
      metricRules: [],
      rubricChecks: [],
      requirements: []
    }),
    ...overrides
  })
  const withBlocks = (...blocks: LessonBlock[]): BlockCatalog => ({
    skeletons: DEFAULT_BLOCK_CATALOG.skeletons,
    blocks: [...DEFAULT_BLOCK_CATALOG.blocks, ...blocks]
  })
  const lbAnd = (id: string): Record<string, unknown> =>
    recipe({ blocks: [lbBlock({}), { id, params: {} }] })

  it('refuses blocks whose evidence modes cannot share one question', () => {
    const catalog = withBlocks(fake({ evidence: 'discrete' }))
    expect(planProblems(lbAnd('fake'), catalog)).toEqual([
      expect.stringContaining('Blocks need different evidence modes')
    ])
  })

  it('refuses a block whose role is not provided yet', () => {
    const catalog = withBlocks(fake({ evidence: 'static', requiresRoles: ['db'] }))
    expect(planProblems(lbAnd('fake'), catalog)).toEqual([
      'Block "fake" needs a "db" role; put it after a block or skeleton that provides one.'
    ])
  })

  it('refuses a surface the block cannot support', () => {
    const catalog = withBlocks(fake({ evidence: 'static', surfaces: ['architect'] }))
    expect(planProblems(lbAnd('fake'), catalog)).toEqual([
      'Block "fake" does not support the classroom surface.'
    ])
  })

  it('refuses a question over the core budget', () => {
    const catalog = withBlocks(
      fake({
        evidence: 'static',
        contribute: (ctx) => ({
          ...fake({}).contribute(ctx),
          rubricChecks: [1, 2, 3, 4].map((index) => ({
            tier: 'core' as const,
            row: {
              id: `extra-${index}`,
              metric: 'summary.errorRate',
              op: '<' as const,
              value: 0.01,
              points: 1
            }
          }))
        })
      })
    )
    expect(planProblems(lbAnd('fake'), catalog)).toEqual([
      'Core checks: 7 of 6 allowed. Remove a block.'
    ])
  })
})
