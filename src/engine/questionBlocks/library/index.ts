import type { LessonBlock, QuestionSkeleton } from '../types'
import { apiGatewayEntryBlock } from './apiGatewayEntry'
import { scaleBehindLoadBalancerBlock } from './scaleBehindLoadBalancer'
import { webAppSkeleton } from './webApp'

export const QUESTION_SKELETONS: readonly QuestionSkeleton[] = [webAppSkeleton]

export const LESSON_BLOCKS: readonly LessonBlock[] = [
  scaleBehindLoadBalancerBlock,
  apiGatewayEntryBlock
]

export function findSkeleton(id: string): QuestionSkeleton | undefined {
  return QUESTION_SKELETONS.find((skeleton) => skeleton.id === id)
}

export function findBlock(id: string): LessonBlock | undefined {
  return LESSON_BLOCKS.find((block) => block.id === id)
}
