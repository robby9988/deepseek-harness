/** Managed `SKILL.md` parsing: accepted documents, invocation defaults, and every rejection. */
import { expect, it } from 'vitest'
import { parseSkillDocument } from '../src/frontmatter.ts'

/** Frontmatter lines every accepted document carries. */
const REQUIRED = ['name: demo-skill', 'description: Demo description']

/** Wrap frontmatter lines and a body into one `SKILL.md`. */
function document(lines: readonly string[], body = '\nUse the skill.\n'): string {
  return ['---', ...lines, '---', body].join('\n')
}

/** Rejection of one document, or a failure when the document is accepted. */
function rejection(raw: string, expectedName = 'demo-skill'): { code?: string; details?: { field?: string; reason?: string } } {
  try {
    parseSkillDocument(raw, expectedName)
  } catch (error) {
    return error as { code?: string; details?: { field?: string; reason?: string } }
  }
  throw new Error('expected the document to be rejected')
}

it('parses every accepted field and trims the body', () => {
  const parsed = parseSkillDocument(document([
    ...REQUIRED,
    'whenToUse: When the demo applies',
    'disable-model-invocation: true',
    'user-invocable: false',
  ], '\n\n  Use the skill.\n\n'), 'demo-skill')
  expect(parsed).toEqual({
    name: 'demo-skill',
    description: 'Demo description',
    whenToUse: 'When the demo applies',
    invocation: { modelInvocable: false, userInvocable: false },
    body: 'Use the skill.',
  })
})

it('defaults both invocation controls to true', () => {
  expect(parseSkillDocument(document(REQUIRED), 'demo-skill').invocation).toEqual({
    modelInvocable: true,
    userInvocable: true,
  })
})

it('reads a CRLF document whose frontmatter ends at the end of the file', () => {
  const raw = ['---', ...REQUIRED, '---'].join('\r\n')
  expect(parseSkillDocument(raw, 'demo-skill')).toMatchObject({ name: 'demo-skill', body: '' })
})

it('omits a whenToUse that is not a non-empty string', () => {
  expect(parseSkillDocument(document([...REQUIRED, 'whenToUse: 42']), 'demo-skill')).not.toHaveProperty('whenToUse')
})

it.each([
  ['a document without any newline', '---'],
  ['a first line that is not a frontmatter fence', 'name: demo-skill\n'],
  ['unterminated frontmatter', `---\n${REQUIRED.join('\n')}\n`],
  ['frontmatter that is not valid YAML', '---\nname: [\n---\nbody'],
  ['frontmatter that is a sequence', '---\n- name\n---\nbody'],
  ['empty frontmatter', '---\n---\nbody'],
  ['a missing name', '---\ndescription: Demo\n---\nbody'],
  ['a name that is not a string', '---\nname: 7\ndescription: Demo\n---\nbody'],
  ['an empty name', '---\nname: ""\ndescription: Demo\n---\nbody'],
  ['a name that is not kebab-case', '---\nname: Demo_Skill\ndescription: Demo\n---\nbody'],
  ['a name that does not match the request', '---\nname: other-skill\ndescription: Demo\n---\nbody'],
  ['a missing description', '---\nname: demo-skill\n---\nbody'],
  ['a description that is not a string', '---\nname: demo-skill\ndescription: 7\n---\nbody'],
  ['an empty description', '---\nname: demo-skill\ndescription: ""\n---\nbody'],
  ['a legacy disableModelInvocation key', '---\nname: demo-skill\ndescription: Demo\ndisableModelInvocation: true\n---\nbody'],
  ['a legacy modelInvocable key', '---\nname: demo-skill\ndescription: Demo\nmodelInvocable: true\n---\nbody'],
  ['a legacy userInvocable key', '---\nname: demo-skill\ndescription: Demo\nuserInvocable: true\n---\nbody'],
])('rejects %s', (_label, raw) => {
  expect(rejection(raw)).toMatchObject({
    code: 'skill-manager/invalid-request',
    details: { field: 'files' },
  })
})

it.each(['true', '"yes"', '"ON"', '"True"', '1', '"1"'])('reads %s as true', (form) => {
  const parsed = parseSkillDocument(document([
    ...REQUIRED,
    `disable-model-invocation: ${form}`,
    `user-invocable: ${form}`,
  ]), 'demo-skill')
  expect(parsed.invocation).toEqual({ modelInvocable: false, userInvocable: true })
})

it.each(['false', '"no"', '"OFF"', '"False"', '0', '"0"'])('reads %s as false', (form) => {
  const parsed = parseSkillDocument(document([
    ...REQUIRED,
    `disable-model-invocation: ${form}`,
    `user-invocable: ${form}`,
  ]), 'demo-skill')
  expect(parsed.invocation).toEqual({ modelInvocable: true, userInvocable: false })
})

it.each(['maybe', '2', 'null', '[]'])('rejects %s as an invocation control', (form) => {
  expect(rejection(document([...REQUIRED, `user-invocable: ${form}`]))).toMatchObject({
    code: 'skill-manager/invalid-request',
    details: { field: 'files' },
  })
})
