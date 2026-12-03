import type { QuestionSkeleton } from '../types'

/**
 * A product with one public entry point. Offers `entry` (the traffic source,
 * fixed) and `edge` (the current front of the request path, which blocks such
 * as an API gateway move forward).
 */
export const webAppSkeleton: QuestionSkeleton = {
  id: 'web-app',
  title: 'Web application',
  summary: 'A product whose users reach the backend through one public entry point.',
  parameters: [
    {
      id: 'company',
      kind: 'string',
      label: 'Company name',
      description: 'Named in the story.',
      default: 'QuickCart'
    },
    {
      id: 'product',
      kind: 'string',
      label: 'Product',
      description: 'What the company runs, with its article: "an e-commerce website".',
      default: 'an e-commerce website'
    },
    {
      id: 'situation',
      kind: 'string',
      label: 'Situation',
      description: 'Why the traffic matters, as a full sentence.',
      default: 'QuickCart is running a major flash sale.'
    }
  ],
  providesRoles: ['entry', 'edge'],
  story: (params) => ({
    opening: [
      `You are the backend architect for ${String(params.product)} called ${String(params.company)}.`,
      String(params.situation)
    ],
    closing: `Build the backend architecture for ${String(params.company)} from available components.`
  }),
  seed: (graph) => {
    graph.addNode(
      {
        id: 'src',
        type: 'api-endpoint',
        category: 'compute',
        role: 'source',
        label: 'Traffic Source'
      },
      { column: 0, roles: ['entry', 'edge'] }
    )
  }
}
