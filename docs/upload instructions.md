# Uploading FieldMotion ops to the cables.gl editor

As of Dec26 there is no automatic upload that gets a repo of ops into cables.gl. The documented cables API and `cables-cli` cannot create ops or put them in a team namespace (checked 19 Dec 2026), so ops go in by hand through the editor. Each op is one `.js` file plus its attachments.

## For each op

Do the steps in this order. If the code is pasted before the attachments exist, the op shows a "Missing attachment(s)" error.

1. **Create the op** 
 - in the editor > top menu > person icon > code new op. 
 - Select team `Ops.Team.FieldMotion`. 
 - Put in the op name. 
 - so the full name shows is for example `Ops.Team.FieldMotion.FieldNoise2DScalar`. 
2. **Add every attachment first.** (generally .frag and .vert files)  
 - Press manage op 
 - Press Create attachment 
 - Name the atachment without the `att_` prefix (The editor adds `att_` itself, and typing it gives `att_att_...` and a missing attachment error.)
 - Paste in the content 
3. **Paste the `.js` file** into the op's code editor and save.

## About the `.json` file in each op folder

**Do nothing with it when uploading to the editor.** Only the `.js` and the attachments go in. The repo op builder builds the ports from the code and keeps its own metadata (id, summary, port list, changelog) when you create the op.
