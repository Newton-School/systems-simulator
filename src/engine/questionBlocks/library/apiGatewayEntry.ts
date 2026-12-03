import type { LessonBlock } from '../types'

const GATEWAY_TYPE = 'api-gateway'
const SERVER_TYPE = 'microservice'

/**
 * Every client request enters through one API gateway. Structure only: the
 * analytic engine treats a gateway as a passthrough, so it never changes the
 * capacity answer of a runtime block it is combined with. Authentication,
 * routing and rate limiting need discrete evidence and belong to a separate
 * block.
 */
export const apiGatewayEntryBlock: LessonBlock = {
  id: 'api-gateway-entry',
  title: 'Single entry through an API gateway',
  summary: 'Send every client request through one API gateway before it reaches any server.',
  conceptIds: ['NET-04', 'API-10'],
  evidence: 'static',
  surfaces: ['architect', 'classroom'],
  questionType: 'open-build',
  requiresRoles: ['edge'],
  providesRoles: ['gateway'],
  parameters: [],
  decisions: () => [],
  contribute: () => ({
    promptSentences: [
      'Every client request must enter through one API gateway before it reaches any backend server.'
    ],
    functionalRequirements: [
      'Send every client request through one API gateway before it reaches any backend server.'
    ],
    nonFunctionalRequirements: [],
    allowedNodeTypes: [GATEWAY_TYPE],
    setupConcepts: ['api-gateway'],
    domains: [],
    structuralRules: [],
    semanticRules: [
      {
        tier: 'core',
        row: {
          id: 'gateway-single-entry',
          kind: 'guardedPath',
          points: 2,
          hardFail: true,
          description: 'Every client-to-server path must pass through the API gateway.',
          from: 'api-endpoint',
          guard: GATEWAY_TYPE,
          to: SERVER_TYPE
        }
      }
    ],
    metricRules: [],
    rubricChecks: [],
    invariants: [],
    requirements: [
      {
        id: 'r-single-entry',
        kind: 'requirement',
        text: 'Every client request must enter through one API gateway before it reaches any backend server.',
        status: 'graded',
        checks: ['gateway-single-entry']
      }
    ],
    classroom: {
      objectives: [
        {
          id: 'single-entry',
          statement: 'The student can make one API gateway the only way into the backend.',
          concept: 'NET-04'
        }
      ],
      controls: [
        {
          id: 'place-api-gateway',
          kind: 'place-component',
          label: 'Place the API gateway',
          component: GATEWAY_TYPE,
          objectiveId: 'single-entry'
        },
        {
          id: 'connect-through-gateway',
          kind: 'connect-components',
          label: 'Route every request through the gateway',
          objectiveId: 'single-entry'
        }
      ],
      checks: [
        {
          id: 'through-gateway',
          template: 'traffic-flows-through',
          via: GATEWAY_TYPE,
          component: SERVER_TYPE,
          label: 'All traffic reaches the servers through the API gateway',
          objectiveId: 'single-entry'
        }
      ]
    },
    advisoryExplanations: [
      {
        code: 'guardedPath.readWriteMix',
        reason:
          'All-traffic guard by design: every client request, read or write, must enter through the single API gateway.'
      }
    ]
  }),
  build: (graph) => {
    const [edge] = graph.withRole('edge')
    const gateway = graph.insertAfter(
      edge,
      {
        id: 'gateway',
        type: GATEWAY_TYPE,
        category: 'network-and-edge',
        role: 'router',
        label: 'API Gateway'
      },
      { roles: ['gateway'] }
    )
    graph.moveRole('edge', gateway)
  },
  nearMisses: () => [
    {
      id: 'gateway-bypass',
      label: 'Side door around the gateway',
      misconception:
        'Having a gateway on the canvas is enough, even if clients can also reach the backend directly.',
      expectedObligationId: 'gateway-single-entry',
      rewrite: (graph) => {
        const [entry] = graph.withRole('entry')
        const [gateway] = graph.withRole('gateway')
        for (const target of graph.targetsOf(gateway)) graph.connect(entry, target)
      }
    }
  ]
}
