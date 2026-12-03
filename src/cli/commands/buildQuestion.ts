import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Palette } from '../ansi'
import type { BuiltQuestion } from '../../engine/questionBlocks/build'
import { LESSON_BLOCKS, QUESTION_SKELETONS } from '../../engine/questionBlocks/library'
import type { ParameterSpec } from '../../engine/questionBlocks/types'
import { GRADING_BUDGET } from '../../engine/questionBlocks/compose'

/** The four author-side files, named exactly as the simulator-question-author skill names them. */
export function builtQuestionFiles(built: BuiltQuestion): Record<string, string> {
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  return {
    [`${built.slug}.simulator-question-project.json`]: json(built.project),
    [`${built.slug}.question-package.json`]: json(built.questionPackage),
    [`${built.slug}.solution-topology.json`]: json(built.solution),
    [`${built.slug}.coverage.json`]: json(built.coverage)
  }
}

export function writeBuiltQuestion(built: BuiltQuestion, directory: string): string[] {
  mkdirSync(directory, { recursive: true })
  return Object.entries(builtQuestionFiles(built)).map(([name, content]) => {
    const path = join(directory, name)
    writeFileSync(path, content)
    return path
  })
}

/** Machine-readable summary for `--json`; the artifacts themselves go to files. */
export function buildQuestionSummary(built: BuiltQuestion, written: string[]): object {
  return {
    slug: built.slug,
    ready: built.ready,
    blockers: built.blockers,
    decisions: built.decisions,
    nearMisses: built.nearMisses,
    ...(built.classroomReferencePassed !== undefined
      ? { classroomReferencePassed: built.classroomReferencePassed }
      : {}),
    tally: built.tally,
    advisories: built.advisories,
    solverRuns: built.solverRuns,
    files: written
  }
}

export function formatBuildReport(built: BuiltQuestion, written: string[], c: Palette): string {
  const ok = `${c.green}✓${c.reset}`
  const bad = `${c.red}✗${c.reset}`
  const lines: string[] = []
  lines.push(
    `${c.bold}${built.slug}${c.reset} ${built.ready ? `${c.green}ready${c.reset}` : `${c.red}not ready${c.reset}`}`
  )
  lines.push('')
  lines.push(
    `${c.bold}Answer${c.reset} ${c.dim}(smallest passing design, ${built.solverRuns} simulator runs)${c.reset}`
  )
  for (const decision of built.decisions)
    lines.push(`  ${decision.label}: ${c.bold}${decision.value}${c.reset}`)
  lines.push('')
  lines.push(`${c.bold}Near misses${c.reset}`)
  for (const nearMiss of built.nearMisses) {
    const classroom =
      nearMiss.classroomFailed === undefined
        ? ''
        : `, Classroom ${nearMiss.classroomFailed ? 'rejects it' : 'accepts it'}`
    lines.push(
      `  ${nearMiss.caught ? ok : bad} ${nearMiss.label} ${c.dim}fails ${nearMiss.failedObligations.join(', ') || 'nothing'} (expected ${nearMiss.expectedObligationId}${classroom})${c.reset}`
    )
  }
  if (built.classroomReferencePassed !== undefined) {
    lines.push(`  ${built.classroomReferencePassed ? ok : bad} Reference passes Classroom grading`)
  }
  lines.push('')
  const { tally } = built
  lines.push(
    `${c.bold}Budget${c.reset} sanity ${tally.sanity}/${GRADING_BUDGET.sanityMax} · carried forward ${tally.carriedForward}/${GRADING_BUDGET.carriedForwardMax} · core ${tally.core}/${GRADING_BUDGET.coreMax} · total ${tally.total}/${GRADING_BUDGET.totalMax}`
  )
  if (built.advisories.length > 0) {
    lines.push(`${c.bold}Studio advisories${c.reset}`)
    for (const advisory of built.advisories) {
      lines.push(`  ${advisory.explained ? ok : bad} ${advisory.code}: ${advisory.message}`)
    }
  }
  if (built.blockers.length > 0) {
    lines.push('')
    lines.push(`${c.bold}${c.red}Blockers${c.reset}`)
    for (const blocker of built.blockers) lines.push(`  ${bad} ${blocker}`)
  }
  if (written.length > 0) {
    lines.push('')
    lines.push(`${c.bold}Wrote${c.reset}`)
    for (const path of written) lines.push(`  ${path}`)
  }
  return `${lines.join('\n')}\n`
}

function formatParameter(spec: ParameterSpec): string {
  if (spec.kind === 'string') return `${spec.id} (text, default "${spec.default}")`
  const unit = spec.unit ? ` ${spec.unit}` : ''
  return `${spec.id} (${spec.min}–${spec.max}${unit}, default ${spec.default})`
}

/** `--list`: every skeleton and block an author can put in a recipe. */
export function formatBlockCatalog(c: Palette): string {
  const lines: string[] = [`${c.bold}Skeletons${c.reset}`]
  for (const skeleton of QUESTION_SKELETONS) {
    lines.push(`  ${c.bold}${skeleton.id}${c.reset}  ${skeleton.summary}`)
    lines.push(`    ${c.dim}provides roles: ${skeleton.providesRoles.join(', ')}${c.reset}`)
    for (const spec of skeleton.parameters)
      lines.push(`    ${c.dim}- ${formatParameter(spec)}${c.reset}`)
  }
  lines.push('')
  lines.push(`${c.bold}Lesson blocks${c.reset}`)
  for (const block of LESSON_BLOCKS) {
    lines.push(`  ${c.bold}${block.id}${c.reset}  ${block.summary}`)
    lines.push(
      `    ${c.dim}concepts ${block.conceptIds.join(', ')} · ${block.evidence} evidence · surfaces ${block.surfaces.join(', ')}${c.reset}`
    )
    lines.push(
      `    ${c.dim}needs roles: ${block.requiresRoles.join(', ') || 'none'} · provides: ${block.providesRoles.join(', ') || 'none'}${c.reset}`
    )
    for (const spec of block.parameters)
      lines.push(`    ${c.dim}- ${formatParameter(spec)}${c.reset}`)
  }
  return `${lines.join('\n')}\n`
}
