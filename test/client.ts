/** Calls tools through a real MCP client connected to the server. */
import { after } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import "./fake.ts";

const { server } = await import("../src/server.ts");
export const client = new Client({ name: "test", version: "1" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
after(() => client.close());

export async function call(name: string, args: object = {}): Promise<any> {
  const res: any = await client.callTool({ name, arguments: { ...args } });
  const text = res.content[0].text;
  if (res.isError) throw new Error(text);
  return JSON.parse(text);
}
