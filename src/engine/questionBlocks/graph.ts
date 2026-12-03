import type { ComponentNode, EdgeDefinition, GlobalConfig, TopologyJSON } from '../core/types'

/** Horizontal distance between layout columns and vertical distance between stacked nodes. */
const COLUMN_WIDTH = 380
const ROW_HEIGHT = 180
const ORIGIN = { x: 80, y: 360 }

export type GraphNodeInput = Omit<ComponentNode, 'position'>

export interface ConnectOptions {
  mode?: EdgeDefinition['mode']
  protocol?: EdgeDefinition['protocol']
}

/**
 * A topology under construction, addressed by role rather than node id so a
 * block can attach to any skeleton that offers the roles it needs ("insert a
 * load balancer after `entry`"). Columns give a readable left-to-right layout.
 */
export class RoleGraph {
  private readonly nodeList: Array<{ node: GraphNodeInput; column: number }> = []
  private edgeList: EdgeDefinition[] = []
  private readonly roleIndex = new Map<string, string[]>()

  addNode(node: GraphNodeInput, options: { column: number; roles?: string[] }): string {
    if (this.nodeList.some((entry) => entry.node.id === node.id)) {
      throw new Error(`Duplicate node id "${node.id}".`)
    }
    this.nodeList.push({ node, column: options.column })
    for (const role of options.roles ?? []) this.assignRole(node.id, role)
    return node.id
  }

  assignRole(nodeId: string, role: string): void {
    const members = this.roleIndex.get(role) ?? []
    if (!members.includes(nodeId)) members.push(nodeId)
    this.roleIndex.set(role, members)
  }

  hasRole(role: string): boolean {
    return (this.roleIndex.get(role)?.length ?? 0) > 0
  }

  /** Node ids holding the role, in insertion order. */
  withRole(role: string): string[] {
    const members = this.roleIndex.get(role)
    if (!members || members.length === 0) throw new Error(`No node has role "${role}".`)
    return [...members]
  }

  columnOf(nodeId: string): number {
    const entry = this.nodeList.find((candidate) => candidate.node.id === nodeId)
    if (!entry) throw new Error(`Unknown node "${nodeId}".`)
    return entry.column
  }

  connect(source: string, target: string, options: ConnectOptions = {}): string {
    const id = `${source}-to-${target}`
    if (this.edgeList.some((edge) => edge.id === id)) return id
    this.edgeList.push(defaultEdge(id, source, target, options))
    return id
  }

  disconnect(source: string, target: string): void {
    this.edgeList = this.edgeList.filter(
      (edge) => !(edge.source === source && edge.target === target)
    )
  }

  removeNode(nodeId: string): void {
    const index = this.nodeList.findIndex((entry) => entry.node.id === nodeId)
    if (index < 0) throw new Error(`Unknown node "${nodeId}".`)
    this.nodeList.splice(index, 1)
    this.edgeList = this.edgeList.filter((edge) => edge.source !== nodeId && edge.target !== nodeId)
    for (const [role, members] of this.roleIndex) {
      this.roleIndex.set(
        role,
        members.filter((member) => member !== nodeId)
      )
    }
  }

  get nodeCount(): number {
    return this.nodeList.length
  }

  toTopology(meta: {
    id: string
    name: string
    global: GlobalConfig
    workload?: TopologyJSON['workload']
  }): TopologyJSON {
    const perColumn = new Map<number, string[]>()
    for (const { node, column } of this.nodeList) {
      perColumn.set(column, [...(perColumn.get(column) ?? []), node.id])
    }
    const nodes: ComponentNode[] = this.nodeList.map(({ node, column }) => {
      const siblings = perColumn.get(column) ?? [node.id]
      const row = siblings.indexOf(node.id)
      const offset = (row - (siblings.length - 1) / 2) * ROW_HEIGHT
      return {
        ...node,
        position: { x: ORIGIN.x + column * COLUMN_WIDTH, y: ORIGIN.y + offset }
      }
    })
    return {
      id: meta.id,
      name: meta.name,
      version: '2.1.0',
      global: meta.global,
      nodes,
      edges: this.edgeList.map((edge) => structuredClone(edge)),
      ...(meta.workload ? { workload: meta.workload } : {})
    }
  }
}

/** Ideal in-data-centre link: never the bottleneck, so only the lesson's components are graded. */
function defaultEdge(
  id: string,
  source: string,
  target: string,
  options: ConnectOptions
): EdgeDefinition {
  return {
    id,
    source,
    target,
    mode: options.mode ?? 'synchronous',
    protocol: options.protocol ?? 'https',
    latency: { distribution: { type: 'constant', value: 1 }, pathType: 'same-dc' },
    bandwidth: 100000,
    maxConcurrentRequests: 2000000,
    packetLossRate: 0,
    errorRate: 0
  }
}

/** `srv-01`, `srv-02`, ... so ids sort in the order they were added. */
export function indexedId(prefix: string, index: number, total: number): string {
  const width = Math.max(2, String(total).length)
  return `${prefix}-${String(index).padStart(width, '0')}`
}
