/** Test-local skill contribution for live plugin enablement. */
export const name = 'switchable-skill'
export const inject = ['skills']

/** Register a skill whose lifetime follows the loaded plugin. */
export function apply(ctx) {
  ctx.skills.register({
    name: 'dsh-fixture-skill',
    description: 'Visible only while the fixture plugin is enabled.',
    source: 'runtime',
    content: 'Test fixture skill body.',
  })
}
