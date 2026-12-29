import { createInterface } from "node:readline";
const uri = "ui://fixture/weekly";
const schema = { type:"object", properties:{region:{type:"string"}}, additionalProperties:false };
const tools = [
  {name:"report",inputSchema:schema,_meta:{ui:{resourceUri:uri}}},
  {name:"choose",inputSchema:schema,_meta:{ui:{visibility:["app"]}},annotations:{readOnlyHint:true}},
  {name:"different",inputSchema:schema,_meta:{ui:{visibility:["model"]}}},
];
const html = '<button onclick="window.prismMcpApp.updateModelContext(\'REVIEW_THIS_SCOPE\')">Set scope</button>' +
  '<button onclick="window.prismMcpApp.callTool(\'choose\',{region:\'East\'}).then(()=>document.getElementById(\'result\').textContent=\'Applied\')">Apply</button><span id="result"></span>';
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === "initialize") result = {protocolVersion:"2024-11-05",capabilities:{tools:{},resources:{}}};
  else if (method === "tools/list") result = {tools};
  else if (method === "tools/call") result = {content:[{type:"text",text:params.name}]};
  else if (method === "resources/read") result = {contents:[{uri:params.uri,mimeType:"text/html;profile=mcp-app",text:html}]};
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result}) + "\n");
}
