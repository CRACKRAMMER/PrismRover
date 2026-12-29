import {test,expect} from "@playwright/test";
import {withChat} from "../fixtures/chat";
import {join} from "node:path";

test("45 · edit shortcuts visually, reject clashes, persist, disable, and restore",async ({page})=>{
 await withChat(page,async()=>{
   const open=async()=>{
     await page.keyboard.press("Control+,");
     await page.getByTestId("settings-group-shortcuts").click();
     const shortcuts=page.locator(".settings-center #settings-shortcuts");
     await expect(shortcuts).toBeVisible({timeout:2500});
     return shortcuts;
   };
   const shortcuts=await open();
   const search=shortcuts.getByRole("searchbox",{name:"Search shortcuts"});
   await search.fill("sidebar");
   const row=shortcuts.locator("[data-binding=K001]");
   const assign=row.getByRole("button",{name:/^Set shortcut Toggle sidebar /});
   await expect(assign).toHaveText("Ctrl+B");
   for (const key of ["Control+k","Control+c","Control+u"]){
      await assign.click();
      await page.keyboard.press(key);
      await expect(page.getByTestId("usage-workspace")).toHaveCount(0);
      await expect(assign).toHaveText("Ctrl+B");
      await expect(shortcuts.getByRole("alert")).toBeVisible();
   }
   await assign.click();
   await page.keyboard.press("Control+Alt+7");
   await expect(assign).toHaveText("Ctrl+Alt+7");
   await search.clear();
   if(process.env.PRISM_EVIDENCE)await shortcuts.locator(".keyboard-settings").screenshot({path:join(process.env.PRISM_EVIDENCE,"keyboard.png")});
   await page.keyboard.press("Escape");
   await expect(shortcuts).toBeHidden();
   const sidebar=page.locator(".desktop-layout aside.rover-side");
   await expect(sidebar).toBeVisible();
   await page.reload();
   const header=page.locator(".thread-head h2");
   await header.click({timeout:3500});
   await page.keyboard.press("Control+b");
   await expect(sidebar).toBeVisible();
   await page.keyboard.press("Control+Alt+7");
   await expect(sidebar).toBeHidden();
   await page.keyboard.press("Control+Alt+7");
   await expect(sidebar).toBeVisible();
   await open();
   await row.getByRole("button",{name:"Disable shortcut Toggle sidebar"}).click();
   await expect(assign).toHaveText("Disabled");
   await shortcuts.getByRole("button",{name:"Changed",exact:true}).click();
   await expect(shortcuts.locator("[data-binding]")).toHaveCount(1);
   await row.getByRole("button",{name:"Reset shortcut Toggle sidebar"}).click();
   await expect(shortcuts.locator("[data-binding]")).toHaveCount(0);
   await shortcuts.getByRole("button",{name:"Changed",exact:true}).click();
   await expect(assign).toHaveText("Ctrl+B");
   await page.setViewportSize({width:390,height:740});
   await expect(assign).toBeVisible();
   expect(await shortcuts.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
 });
});
