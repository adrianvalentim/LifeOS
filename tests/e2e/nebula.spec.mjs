import { expect, test } from './fixtures.mjs';

const post = async (app, name, input) => (await fetch(`${app.url}/api/run/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })).json();
const saved = (app, title) => async () => (await app.store()).nebula?.ideas.find((idea) => idea.title === title) || null;
const shelfOf = (app, title) => async () => (await saved(app, title)())?.shelf;
const rows = (page, shelf) => page.locator(`.shelf.is-${shelf} [data-row]`);

test('new ideas are sorted by simple questions, and two answers choose the one for Now', async ({ app, page }) => {
  await app.goto('/nebula');
  const line = page.getByRole('textbox', { name: /New idea/ });
  for (const title of ['A repair café #life', 'Paper observatory', 'Learn to sail', 'Glow ink']) {
    await line.fill(title);
    await line.press('Enter');
    await expect(line).toHaveValue('');
  }
  await expect(rows(page, 'fresh')).toHaveCount(4);
  expect(await saved(app, 'A repair café')()).toMatchObject({ area: 'life', shelf: null });

  await page.getByRole('button', { name: 'Sort', exact: true }).click();
  const title = page.locator('.flow-title');
  await expect(title).toHaveText('A repair café');
  await page.keyboard.press('1'); // soon
  await expect(title).toHaveText('Paper observatory');
  await page.keyboard.press('1');
  await expect(page.getByRole('heading', { name: 'Which matters more?' })).toBeVisible();
  await page.keyboard.press('ArrowLeft'); // the new one
  await expect(title).toHaveText('Learn to sail');
  await page.getByRole('button', { name: /just a nice idea/ }).click();
  await expect(title).toHaveText('Glow ink');
  await page.keyboard.press('4'); // let it go
  await expect(rows(page, 'next')).toHaveText(['Paper observatory', 'A repair café']);
  await expect(rows(page, 'someday')).toHaveText(['Learn to sail']);
  await expect.poll(async () => (await saved(app, 'Glow ink')()).state).toBe('resting');

  await page.getByRole('button', { name: 'Choose', exact: true }).click();
  await page.locator('.duel', { hasText: 'A repair café' }).click();
  await expect(page.locator('.now-title')).toHaveText('A repair café');
  await expect.poll(shelfOf(app, 'A repair café')).toBe('now');
});

test('priorities change by dragging and from the keyboard, and a full shelf makes room', async ({ app, page }) => {
  for (const [title, shelf] of [['One', 'next'], ['Two', 'next'], ['Three', 'next'], ['Four', 'later'], ['Five', 'later']]) await post(app, 'nebula.capture', { title, shelf });
  await app.goto('/nebula');
  const drag = async (from, to, edge) => {
    const a = await from.boundingBox(); const b = await to.boundingBox();
    await page.mouse.move(a.x + 60, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 70, a.y + a.height / 2 - 12, { steps: 4 });
    await page.mouse.move(b.x + 70, b.y + b.height * edge, { steps: 8 });
    await page.mouse.up();
  };
  await drag(rows(page, 'later').filter({ hasText: 'Five' }), rows(page, 'next').filter({ hasText: 'One' }), 0.2);
  await expect(rows(page, 'next')).toHaveText(['Five', 'One', 'Two']);
  await expect(rows(page, 'later')).toHaveText(['Three', 'Four']);
  await expect.poll(shelfOf(app, 'Three')).toBe('later');

  await rows(page, 'later').filter({ hasText: 'Four' }).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(rows(page, 'later')).toHaveText(['Four', 'Three']);
  await page.keyboard.press('1');
  await expect(page.locator('.now-title')).toHaveText('Four');
  await expect.poll(shelfOf(app, 'Four')).toBe('now');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(rows(page, 'later')).toHaveText(['Four', 'Three']);
});

test('an idea is shaped in place, begun as a project, and one undo brings it back', async ({ app, page }) => {
  await post(app, 'nebula.capture', { title: 'Paper observatory', shelf: 'now' });
  await app.goto('/nebula');
  const idea = saved(app, 'Paper observatory');
  await page.locator('.now-step textarea').fill('Fold one dome');
  await expect.poll(async () => (await idea()).firstStep).toBe('Fold one dome');
  await page.locator('.now-title').click();
  await page.locator('[data-nebula-field="why"]').fill('To look up more often');
  await expect.poll(async () => (await idea()).why).toBe('To look up more often');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/nebula$/);

  await page.locator('.now').getByRole('button', { name: 'Begin' }).click();
  await page.getByRole('menuitem', { name: 'A project' }).click();
  await page.locator('.menu').last().getByRole('menuitem').first().click();
  await expect(page).toHaveURL(/\/projects\/paper-observatory/);
  expect((await idea()).state).toBe('launched');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await idea()).shelf).toBe('now');
  expect((await app.store()).projects.some((project) => project.name === 'Paper observatory')).toBe(false);
});

test('what an agent leaves appears live on its idea and can be turned down', async ({ app, page }) => {
  await app.goto('/nebula');
  await post(app, 'nebula.capture', { title: 'Science night', moment: 'A grant opens', shelf: 'later' });
  await post(app, 'nebula.signal', { idea: 'Science night', kind: 'opportunity', text: 'The city opened its culture grant.', from: 'Codex' });
  await expect(rows(page, 'later').getByRole('img', { name: 'Codex: The city opened its culture grant.' })).toBeVisible();
  await rows(page, 'later').click();
  await page.getByRole('button', { name: 'Not for me' }).click();
  await expect.poll(async () => (await saved(app, 'Science night')()).signals[0].verdict).toBe('dismissed');
  await expect(rows(page, 'later').getByRole('img')).toHaveCount(0);
});

test('quick capture reaches Nebula, and an idea can be let go, brought back and deleted', async ({ app, page }) => {
  await app.goto('/nebula');
  await page.keyboard.press('n');
  const capture = page.getByRole('dialog', { name: 'Quick capture' });
  await expect(capture.getByRole('tab', { name: 'Idea', exact: true })).toHaveAttribute('aria-selected', 'true');
  await capture.getByRole('textbox').fill('Learn to sail');
  await page.keyboard.press('Enter');
  await rows(page, 'fresh').click();
  await page.getByRole('button', { name: 'Let it go' }).click();
  const idea = saved(app, 'Learn to sail');
  await expect.poll(async () => (await idea()).state).toBe('resting');
  await page.getByText('1 let go').click();
  await page.getByRole('button', { name: 'Bring back' }).click();
  await rows(page, 'fresh').click();
  await page.locator('.nebula-panel').getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete idea' }).click();
  await expect.poll(idea).toBeNull();
});
