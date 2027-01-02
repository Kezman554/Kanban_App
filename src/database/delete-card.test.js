const KanbanDatabase = require('./operations');
const fs = require('fs');
const path = require('path');

// Run with Electron's Node (better-sqlite3 is built against the Electron ABI):
//   $env:ELECTRON_RUN_AS_NODE=1; & .\node_modules\.bin\electron.cmd src\database\delete-card.test.js

const testDbPath = path.join(__dirname, '../../test-delete-card.db');

function cleanup() {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
}

// Both projects have a card U, and a card V that depends on it. AU is there
// because the clean-up's LIKE search for "U" finds it too.
function project(slug, extraCards = []) {
  return {
    name: slug,
    slug,
    phases: [{
      name: 'Phase 1',
      subphases: [{
        name: 'Subphase 1',
        cards: [
          { session_letter: 'T', title: 'T' },
          { session_letter: 'U', title: 'U', status: 'Done' },
          { session_letter: 'V', title: 'V', depends_on_cards: ['T', 'U'] },
          { session_letter: 'AU', title: 'AU' },
          { session_letter: 'AV', title: 'AV', depends_on_cards: ['AU'] },
          ...extraCards,
        ],
      }],
    }],
  };
}

function runTests() {
  console.log('🧪 deleteCard tests (clean-up stays inside the project)...\n');

  let passed = 0;
  let failed = 0;
  const check = (name, condition, detail) => {
    if (condition) {
      console.log(`✅ PASSED: ${name}`);
      passed++;
    } else {
      console.log(`❌ FAILED: ${name}${detail ? ` — ${detail}` : ''}`);
      failed++;
    }
  };

  cleanup();
  const db = new KanbanDatabase(testDbPath);

  try {
    const gymId = db.createProject(project('gymsync'));
    const otherId = db.createProject(project('other', [
      { session_letter: 'W', title: 'W', external_dependencies: [{ project_slug: 'gymsync', card_letter: 'U' }] },
    ]));

    const cards = (projectId) => Object.fromEntries(
      db.getProject(projectId).phases[0].subphases[0].cards.map(c => [c.session_letter, c])
    );
    // Stored rows, updated_at included. Backdated so any write shows up:
    // CURRENT_TIMESTAMP only has one-second resolution.
    db.db.prepare("UPDATE cards SET updated_at = '2000-01-01 00:00:00'").run();
    const rows = (projectId) => JSON.stringify(db.db.prepare(`
      SELECT c.* FROM cards c
      JOIN subphases s ON c.subphase_id = s.id
      JOIN phases p ON s.phase_id = p.id
      WHERE p.project_id = ? ORDER BY c.id
    `).all(projectId));

    const otherBefore = rows(otherId);
    check('W is not blocked while gymsync U is Done', db.getBlockedReason(cards(otherId).W.id) === null);

    const result = db.deleteCard(cards(gymId).U.id);

    const gym = cards(gymId);
    check('Returns the deleted letter', result.deletedLetter === 'U');
    check('U is gone from its own project', !gym.U);
    check('V in the same project loses U and keeps T',
      JSON.stringify(gym.V.depends_on_cards) === '["T"]', JSON.stringify(gym.V.depends_on_cards));
    check('AV in the same project keeps AU',
      JSON.stringify(gym.AV.depends_on_cards) === '["AU"]', JSON.stringify(gym.AV.depends_on_cards));

    const other = cards(otherId);
    check('The other project still has its U', Boolean(other.U));
    check("The other project's V still depends on U",
      JSON.stringify(other.V.depends_on_cards) === '["T","U"]', JSON.stringify(other.V.depends_on_cards));
    check('Every stored card row in the other project is unchanged', rows(otherId) === otherBefore);

    // external_dependencies are deliberately left alone, so this link now
    // points at nothing and blocks W
    const link = other.W.external_dependencies[0];
    check('An external link to the deleted card is kept, unresolved',
      link && link.card_letter === 'U' && link.status === null && link.resolved === false,
      JSON.stringify(link));
    check('W is now blocked by the missing card',
      db.getBlockedReason(other.W.id) === 'Waiting on external: gymsync/U', db.getBlockedReason(other.W.id));
  } catch (error) {
    console.error('❌ Unexpected error:', error);
    failed++;
  } finally {
    db.close();
    cleanup();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
