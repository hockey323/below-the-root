"""Command menu CHEATS item opens the separate cheats sidebar and mutates quest state."""
from browser_helpers import browser_page, observe, until
from playwright.sync_api import expect


with browser_page('/play?player=0', viewport={'width': 1280, 'height': 860}) as page:
    page.keyboard.press('f')
    until(page, 's => s.state.commandMenuOpen')
    panel = ''.join(chr(value & 127) for value in observe(page)['panel'])
    assert 'CHEATS' in panel

    # Navigate to (col 4, row 3) = CHEATS and press Space.
    for _ in range(3):
        page.keyboard.press('ArrowDown')
    for _ in range(4):
        page.keyboard.press('ArrowRight')
    page.keyboard.press('Space')
    until(page, 's => !s.state.commandMenuOpen')

    cheats_panel = page.locator('#cheats-panel')
    expect(cheats_panel).to_be_visible()

    cheats_panel.get_by_role('button', name='Wand of Befal').click()
    cheats_panel.get_by_role('button', name='Strange Elixer').click()
    cheats_panel.get_by_role('button', name='+5 Spirit').click()
    cheats_panel.get_by_label('Shuba never tears').check()
    cheats_panel.get_by_label('Food & Rest stay maxed').check()

    # Section headers collapse and expand their contents.
    cheats_panel.locator('summary', has_text='Protections & Modes').click()
    expect(cheats_panel.get_by_label('Shuba never tears')).to_be_hidden()
    cheats_panel.locator('summary', has_text='Protections & Modes').click()
    expect(cheats_panel.get_by_label('Shuba never tears')).to_be_visible()

    state = observe(page)['checkpoint']
    assert state['player']['spiritLimit'] == 10
    assert any(o['class'] == 3 and o['carried'] for o in state['objects'])
    assert any(o['class'] == 14 and o['carried'] for o in state['objects'])

    # Opening AI panel closes the cheats panel cleanly.
    page.locator('#llm-toggle').click()
    expect(page.locator('#llm-panel')).to_be_visible()
    expect(cheats_panel).to_be_hidden()

    # Re-opening CHEATS closes AI panel and preserves cheat toggles.
    page.keyboard.press('f')
    until(page, 's => s.state.commandMenuOpen')
    for _ in range(3):
        page.keyboard.press('ArrowDown')
    for _ in range(4):
        page.keyboard.press('ArrowRight')
    page.keyboard.press('Space')
    until(page, 's => !s.state.commandMenuOpen')
    expect(cheats_panel).to_be_visible()
    expect(page.locator('#llm-panel')).to_be_hidden()
    expect(cheats_panel.get_by_label('Shuba never tears')).to_be_checked()

print('browser_cheats_test: menu entry, separate sidebar, and cheat mutations passed')
