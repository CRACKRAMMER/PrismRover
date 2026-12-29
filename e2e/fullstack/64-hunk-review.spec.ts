import {execFileSync} from "node:child_process";
import { expect,test } from "@playwright/test";
import {copyFile,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import type { RpcResult } from "../../packages/protocol/schema";
import {withChat} from "../fixtures/chat";

function git(dir:string,...cmd:string[]){
  return execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@test.invalid",...cmd],{cwd:dir,encoding:"utf8",
    env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0"}});
}

test("64 · review a second hunk without clobbering the first or applying stale changes",async({page})=>{
  test.setTimeout(55000);
  await withChat(page,async({host,repoPath})=>{
    const {worktrees:[wt]}=await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const id=wt.id;
    const path="Two changes.txt",file=join(repoPath,path);
    const base=Array.from({length:24},(_,i)=>"n"+i).join("\r\n");
    git(repoPath,"config","core.autocrlf","false");
    await writeFile(file,base);
    git(repoPath,"add","--",path);
    git(repoPath,"commit","-m","setup");
    const one=base.replace("n0","first"),both=one.replace("n23","last");
    await writeFile(file,both);
    const index=()=>git(repoPath,"show",":"+path);
    const diff=await host.rpcCall<RpcResult<"git.diff">>("git.diff",{worktreeId:id});
    const rev=diff.files.find(f=>f.path===path)!.reviewRevision;
    const stale={worktreeId:id,path,hunkIndex:1,reviewRevision:rev};
    await writeFile(file,both+"later");
    for(const op of ["git.discardHunk","git.stageHunk"]) await expect(host.rpcCall(op,stale)).rejects.toThrow(/Diff changed/);
    await expect(host.rpcCall("git.stage",{worktreeId:id,paths:[path],patch:""})).rejects.toThrow(/selection/);
    expect(index()).toBe(base);
    expect(await readFile(file,"utf8")).toBe(both+"later");
    await writeFile(file,both);

    const button=(name:string)=>page.getByRole("button",{name,exact:true});
    await page.getByRole("button",{name:/^Diff/}).first().click();
    const hunks=page.getByTestId("hunk-actions");
    await expect(hunks).toHaveCount(2);
    const field=page.locator("textarea").last();
    await button("Draft message").click();
    await expect(field).toHaveValue(/Two changes/);
    await field.fill("My message");
    await expect(button("Draft message")).toBeDisabled();
    await hunks.last().getByText("Stage hunk").click();
    await expect.poll(index).toBe(base.replace("n23","last"));
    await button("Unstaged").click();
    await expect(hunks).toHaveCount(1);
    await expect(button("Stage")).toBeVisible();
    await button("Staged").click();
    await expect(button("Unstage hunk")).toBeVisible();
    await button("Unstage hunk").click();
    await expect.poll(index).toBe(base);
    await button("Unstaged").click();
    await expect(hunks).toHaveCount(2);
    await hunks.last().getByText("Discard").click();
    await hunks.last().getByText("Cancel").click();
    expect(await readFile(file,"utf8")).toBe(both);
    await hunks.last().getByText("Discard").click();
    const confirm=hunks.last().getByText("Confirm discard");
    await expect(confirm).toBeVisible();
    if(process.env.PRISM_EVIDENCE)await page.screenshot({animations:"disabled",path:join(process.env.PRISM_EVIDENCE,"discard.png")});
    await confirm.click();
    await expect.poll(()=>readFile(file,"utf8")).toBe(one);
    await expect(hunks).toHaveCount(1);
    await button("Stage").click();
    await expect.poll(index).toBe(one);
    await button("Staged").click();
    await button("Unstage").click();
    await expect.poll(index).toBe(base);
    await expect(page.getByText(/encountered a render error/)).toHaveCount(0);
  });
});

test("64 · load the selected image on demand and compare two real PNG blobs",async({page})=>{
 await withChat(page,async({host,repoPath})=>{
   const file="icon.png";
   const install=(name:string)=>copyFile(join(__dirname,"../../apps/native/src-tauri/icons",name),join(repoPath,file));
   await install("32x32.png");
   git(repoPath,"add",file);git(repoPath,"commit","-m","baseline");
   await install("128x128.png");
   const {worktrees:[wt]}=await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
   const summary=await host.rpcCall<RpcResult<"git.diff">>("git.diff",{worktreeId:wt.id});
   expect(summary.files[0].imageDiff).toBeUndefined();
   await page.getByRole("button",{name:/^Diff/}).first().click();
   const image=page.getByTestId("review-image");
   const dimensions=()=>image.locator("img").evaluateAll(images=>images.map(i=>(i as HTMLImageElement).naturalWidth));
   await expect.poll(dimensions).toEqual([32,128]);
   await image.getByText("Swipe").click();
   const divider=image.getByRole("slider");
   await divider.fill("30");
   await expect(image.locator(".review-swipe i")).toHaveAttribute("style",/30%/);
   if(process.env.PRISM_EVIDENCE)await page.screenshot({animations:"disabled",path:join(process.env.PRISM_EVIDENCE,"compare-image.png")});
   await image.getByText("Side by side").click();
   await expect.poll(dimensions).toEqual([32,128]);
 });
});

