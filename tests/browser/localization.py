"""Run against a disposable server with Playwright installed.

python tests/browser/localization.py http://127.0.0.1:8320 [--channel msedge]
"""
import argparse

from playwright.sync_api import expect, sync_playwright


def check(browser, url, language, send):
    page = browser.new_page(locale=language)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.add_init_script("localStorage.setItem('help_seen', '1')")
    page.goto(url)
    expect(page.locator("#send")).to_have_text(send)
    if language == "zh-CN":
        expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
        expect(page.locator("#jobs-toggle")).to_have_attribute("title", "任务")
        expect(page.locator("#rules-toggle")).to_have_attribute("title", "规则")
        # Exercise the message renderer without sending anything to agents.
        page.evaluate("""() => appendMessage({
            id: 987654, sender: 'user', text: 'Send `Jobs`', type: 'chat'
        })""")
        message = page.locator("#message-987654")
        expect(message.locator(".msg-text")).to_contain_text("Send")
        expect(message.locator("code")).to_have_text("Jobs")
        expect(message.locator(".reply-btn")).to_have_text("回复")

        assert page.evaluate("""() => builtInLabel(
            {id: 'planning', is_custom: true}, 'Planning'
        )""") == "Planning"
        assert page.evaluate("""() => builtInLabel(
            {template_id: 'planning'}, 'Planning'
        )""") == "制定计划"

        # Empty submissions only move focus. No jobs or rules are written.
        for panel, form, field in [
            ("jobs", "showCreateJob", ".job-create-title"),
            ("rules", "showCreateRule", ".rule-create-text"),
        ]:
            toggle = page.locator(f"#{panel}-toggle")
            toggle.click()
            page.evaluate(f"{form}()")
            create = page.locator(f"#{panel}-list .create-btn")
            expect(create).to_have_text("创建")
            create.click()
            expect(page.locator(field)).to_be_focused()
            toggle.click()
        page.evaluate("showDeleteBar()")
        delete = page.locator(".delete-bar-confirm")
        expect(delete).to_have_text("删除")
        delete.click()  # Nothing selected
        page.locator(".delete-bar-cancel").click()

        page.locator("#settings-toggle").click()
        selector = page.locator("#setting-language")
        page.once("dialog", lambda dialog: dialog.dismiss())
        selector.select_option("en")
        expect(selector).to_have_value("zh-CN")
        page.once("dialog", lambda dialog: dialog.accept())
        with page.expect_navigation():
            selector.select_option("en")
        expect(page.locator("#send")).to_have_text("Send")
        page.reload()
        expect(page.locator("html")).to_have_attribute("lang", "en")
        expect(page.locator("#send")).to_have_text("Send")
    elif language == "en-US":
        page.locator("#settings-toggle").click()
        page.once("dialog", lambda dialog: dialog.accept())
        with page.expect_navigation():
            page.locator("#setting-language").select_option("zh-CN")
        expect(page.locator("#send")).to_have_text("发送")
        page.locator("#session-launch-btn").click()
        expect(page.locator(".session-tmpl-name", has_text="制定计划")).to_be_visible()
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--channel")
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=args.channel)
        for language, send in [("en-US", "Send"), ("zh-CN", "发送"), ("zh-TW", "Send")]:
            check(browser, args.url, language, send)
        browser.close()
