import { indexedId } from '../graph'
import type { BlockContext, LessonBlock } from '../types'

const SERVER_TYPE = 'microservice'
const SERVER_COST_PER_HOUR = 0.192

function numbers(ctx: BlockContext): { peak: number; capacity: number; utilization: number } {
  return {
    peak: Number(ctx.params.peakRps),
    capacity: Number(ctx.params.serverCapacityRps),
    utilization: Number(ctx.params.maxUtilizationPercent) / 100
  }
}

const formatCount = (value: number): string => value.toLocaleString('en-US')

/**
 * Long enough that even a one-server design produces more events than the
 * discrete engine accepts, so every design is graded analytically (steady-state
 * capacity does not depend on run length).
 */
function runSeconds(peak: number): number {
  return Math.max(5, Math.ceil(1_000_000 / peak))
}

/**
 * Size a stateless server fleet behind a load balancer for a stated peak and
 * headroom budget. The learner places the balancer and chooses the copy count;
 * the per-server capacity is a given, never a setting to tune.
 */
export const scaleBehindLoadBalancerBlock: LessonBlock = {
  id: 'scale-behind-load-balancer',
  title: 'Scale servers behind a load balancer',
  summary:
    'Route traffic through a load balancer and choose enough server copies to carry the peak within a utilization budget.',
  conceptIds: ['NET-05', 'SC-05', 'SC-08', 'CMP-02'],
  evidence: 'analytic',
  surfaces: ['architect', 'classroom'],
  questionType: 'scaling',
  workloadCategory: 'read-heavy',
  requiresRoles: ['entry'],
  providesRoles: ['app'],
  parameters: [
    {
      id: 'peakRps',
      kind: 'number',
      label: 'Peak traffic',
      description: 'Requests per second at the busiest moment.',
      unit: 'req/s',
      min: 10_000,
      max: 10_000_000,
      step: 1000,
      default: 1_000_000
    },
    {
      id: 'serverCapacityRps',
      kind: 'number',
      label: 'Server capacity',
      description: 'Requests per second one server can handle at 100%.',
      unit: 'req/s',
      min: 100,
      max: 1_000_000,
      step: 100,
      default: 100_000
    },
    {
      id: 'maxUtilizationPercent',
      kind: 'number',
      label: 'Utilization budget',
      description: 'The highest share of its capacity any server may use.',
      unit: '%',
      min: 50,
      max: 95,
      step: 1,
      default: 80
    }
  ],
  decisions: (ctx) => {
    const { peak, capacity, utilization } = numbers(ctx)
    const napkin = Math.ceil(peak / (capacity * utilization))
    return [
      {
        id: 'servers',
        label: 'Number of server copies',
        min: 1,
        max: Math.max(4, napkin * 2)
      }
    ]
  },
  contribute: (ctx) => {
    const { peak, capacity, utilization } = numbers(ctx)
    const percent = Math.round(utilization * 100)
    return {
      promptSentences: [
        `At peak, users send up to ${formatCount(peak)} requests per second.`,
        `Each backend server can handle a maximum of ${formatCount(capacity)} requests per second. To keep the servers stable, use no more than ${percent}% of each server's capacity.`,
        'The load balancer distributes incoming requests evenly across every backend server you add.'
      ],
      functionalRequirements: [
        'Accept incoming user traffic through a load balancer.',
        'Distribute traffic evenly across a pool of backend servers.',
        'Serve the full offered load without dropping requests.'
      ],
      nonFunctionalRequirements: [
        {
          id: 'nfr-throughput',
          metric: 'throughput',
          operator: '>=',
          value: peak,
          unit: 'req_per_sec'
        },
        { id: 'nfr-error-rate', metric: 'error_rate', operator: '<', value: 1, unit: 'percent' }
      ],
      allowedNodeTypes: ['api-endpoint', 'load-balancer', SERVER_TYPE],
      setupConcepts: ['horizontal-scaling', 'capacity-headroom', 'load-balancing'],
      domains: ['compute'],
      structuralRules: [],
      semanticRules: [
        {
          tier: 'sanity',
          row: {
            id: 'balancer-in-middle',
            kind: 'placement',
            points: 1,
            hardFail: true,
            description:
              'Place the load balancer between incoming traffic and the backend servers.',
            componentType: 'load-balancer',
            betweenFrom: 'api-endpoint',
            betweenTo: SERVER_TYPE
          }
        }
      ],
      metricRules: [
        {
          tier: 'core',
          row: {
            id: 'error-rate-target',
            description: 'Keep errors under 1%: drop virtually no requests at peak.',
            metric: 'error_rate',
            operator: '<',
            value: 1,
            unit: 'percent'
          }
        }
      ],
      rubricChecks: [
        {
          tier: 'core',
          row: {
            id: 'serves-peak',
            description: `Serve the full load: total throughput reaches ${formatCount(peak)} req/s.`,
            metric: 'summary.throughput',
            op: '>=',
            value: peak,
            points: 1
          }
        },
        {
          tier: 'core',
          row: {
            id: 'within-headroom',
            description: `Stay within the headroom budget: no server runs above ${percent}% of its capacity.`,
            metric: 'invariantViolations.count',
            op: '==',
            value: 0,
            points: 2
          }
        }
      ],
      invariants: [
        {
          id: `headroom-${percent}`,
          description: `No server may exceed ${percent}% of its capacity at peak`,
          condition: `perNode.maxUtilization <= ${utilization}`
        }
      ],
      workload: {
        baseRps: peak,
        readPercent: 100,
        requestSizeBytes: 100,
        durationSeconds: runSeconds(peak),
        description: `Sustain the ${formatCount(peak)} req/s peak within the ${percent}% server headroom budget.`
      },
      requirements: [
        {
          id: 'nfr-throughput',
          kind: 'nfr',
          text: `At peak, users send up to ${formatCount(peak)} requests per second.`,
          status: 'graded',
          checks: ['serves-peak']
        },
        {
          id: 'nfr-error-rate',
          kind: 'nfr',
          text: 'Serve the full offered load without dropping requests.',
          status: 'graded',
          checks: ['error-rate-target']
        },
        {
          id: 'r-headroom',
          kind: 'requirement',
          text: `Use no more than ${percent}% of each server's capacity.`,
          status: 'graded',
          checks: ['within-headroom']
        },
        {
          id: 'r-balancer',
          kind: 'requirement',
          text: 'Accept incoming user traffic through a load balancer.',
          status: 'covered',
          checks: ['balancer-in-middle']
        },
        {
          id: 'r-server-pool',
          kind: 'requirement',
          text: 'Distribute traffic evenly across a pool of backend servers.',
          status: 'covered',
          checks: ['balancer-in-middle']
        },
        {
          id: 'r-server-capacity',
          kind: 'requirement',
          text: `Each backend server can handle a maximum of ${formatCount(capacity)} requests per second.`,
          status: 'explained',
          reason:
            'A fixed server property that sets the arithmetic; the headroom and throughput checks grade its consequence.'
        }
      ],
      classroom: {
        givens: {
          [SERVER_TYPE]: {
            label: 'Server',
            capacityRps: capacity,
            costPerHour: SERVER_COST_PER_HOUR
          }
        },
        targets: { maxUtilization: utilization, maxErrorRate: 0.01 },
        objectives: [
          {
            id: 'request-path',
            statement: 'The student can route incoming traffic through a load balancer.',
            concept: 'NET-05'
          },
          {
            id: 'capacity-planning',
            statement:
              'The student can choose enough server copies to serve peak traffic with headroom.',
            concept: 'SC-05'
          }
        ],
        controls: [
          {
            id: 'place-users',
            kind: 'place-component',
            label: 'Place the users entry point',
            component: 'api-endpoint',
            objectiveId: 'request-path'
          },
          {
            id: 'place-load-balancer',
            kind: 'place-component',
            label: 'Place the load balancer',
            component: 'load-balancer',
            objectiveId: 'request-path'
          },
          {
            id: 'connect-request-path',
            kind: 'connect-components',
            label: 'Connect the request path',
            objectiveId: 'request-path'
          },
          {
            id: 'place-servers',
            kind: 'place-component',
            label: 'Place the server fleet',
            component: SERVER_TYPE,
            objectiveId: 'capacity-planning'
          },
          {
            id: 'scale-servers',
            kind: 'copies',
            label: 'Choose the number of server copies',
            component: SERVER_TYPE,
            objectiveId: 'capacity-planning'
          }
        ],
        checks: [
          {
            id: 'through-lb',
            template: 'traffic-flows-through',
            via: 'load-balancer',
            component: SERVER_TYPE,
            label: 'All traffic reaches the servers through the load balancer',
            objectiveId: 'request-path'
          },
          {
            id: 'serves-all',
            template: 'serves-all-traffic',
            label: 'Every request is served',
            objectiveId: 'capacity-planning'
          },
          {
            id: 'headroom',
            template: 'within-target-utilization',
            component: SERVER_TYPE,
            label: `Every server stays at or below ${percent}% utilization`,
            points: 2,
            objectiveId: 'capacity-planning'
          },
          {
            id: 'right-size',
            template: 'right-sized',
            component: SERVER_TYPE,
            factor: 1.5,
            severity: 'feedback',
            label: "The fleet isn't much bigger than it needs to be"
          }
        ]
      }
    }
  },
  build: (graph, ctx, decisions) => {
    const { capacity } = numbers(ctx)
    const [entry] = graph.withRole('entry')
    const column = graph.columnOf(entry) + 1
    const balancer = graph.addNode(
      {
        id: 'lb',
        type: 'load-balancer-l7',
        category: 'network-and-edge',
        role: 'router',
        label: 'Load Balancer L7',
        config: { routingStrategy: 'round-robin' }
      },
      { column }
    )
    graph.connect(entry, balancer)
    const count = decisions.servers
    for (let index = 1; index <= count; index += 1) {
      const server = graph.addNode(
        {
          id: indexedId('srv', index, count),
          type: SERVER_TYPE,
          category: 'compute',
          role: 'processor',
          label: `API Server ${index}`,
          config: { capacityRps: capacity, capacityAuthored: true }
        },
        { column: column + 1, roles: ['app'] }
      )
      graph.connect(balancer, server)
    }
  },
  nearMisses: (ctx) => {
    const percent = Math.round(numbers(ctx).utilization * 100)
    return [
      {
        id: 'one-server-short',
        label: 'One server too few',
        misconception: `Enough servers to carry the peak at 100% is enough; the ${percent}% headroom budget does not matter.`,
        expectedObligationId: 'within-headroom',
        decisionDelta: { servers: -1 }
      }
    ]
  }
}
