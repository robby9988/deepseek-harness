import { expect, it } from 'vitest'
import { parseSkillFrontmatter } from '../src/frontmatter.ts'

it('reads the name and description a document declares', () => {
  expect(parseSkillFrontmatter('---\r\nname: alpha\r\ndescription: Does one thing\r\n---\r\nBody')).toEqual({
    name: 'alpha', description: 'Does one thing',
  })
})

it('accepts a block that ends the document', () => {
  expect(parseSkillFrontmatter('---\nname: alpha\ndescription: Does one thing\n---')).toEqual({
    name: 'alpha', description: 'Does one thing',
  })
})

it.each([
  ['no frontmatter block', '# alpha\n'],
  ['an unterminated block', '---\nname: alpha\ndescription: Does one thing\n'],
  ['a block that is not YAML', '---\nname: [alpha\ndescription: x\n---\n'],
  ['a block that is not a mapping', '---\n- alpha\n- Does one thing\n---\n'],
  ['a block without the fields', '---\ntitle: alpha\n---\n'],
  ['a name no skill installs under', '---\nname: Alpha Skill\ndescription: Does one thing\n---\n'],
  ['a blank description', '---\nname: alpha\ndescription: "   "\n---\n'],
])('rejects %s', (_case, document) => {
  expect(parseSkillFrontmatter(document)).toBeUndefined()
})
