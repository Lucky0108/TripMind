export class ToolRegistry {
  constructor() {
    this.tools = new Map();
  }

  register({ name, description, schema, execute }) {
    if (this.tools.has(name)) throw new Error(`Tool already registered: ${name}`);
    this.tools.set(name, { name, description, schema, execute });
    return this;
  }

  definitions() {
    return [...this.tools.values()].map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: toJsonSchema(tool.schema),
      },
    }));
  }

  async execute(name, raw, context) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    let args;
    try {
      args = tool.schema.parse(raw);
    } catch (error) {
      throw new Error(`Invalid arguments for ${name}: ${error.issues?.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') || error.message}`);
    }
    return tool.execute(args, context);
  }
}

function isOptionalNode(schema) {
  let current = schema;
  while (current?._def) {
    const type = current._def.typeName;
    if (type === 'ZodOptional' || type === 'ZodDefault') return true;
    if (type === 'ZodNullable') {
      current = current._def.innerType;
      continue;
    }
    if (type === 'ZodEffects') {
      current = current._def.schema;
      continue;
    }
    break;
  }
  return false;
}

// OpenAI needs JSON Schema; this compact converter covers the schema types used by travel tools.
function toJsonSchema(schema) {
  const definition = schema._def;
  const type = definition.typeName;

  if (type === 'ZodOptional' || type === 'ZodDefault') return toJsonSchema(definition.innerType);
  if (type === 'ZodNullable') return { ...toJsonSchema(definition.innerType), nullable: true };
  if (type === 'ZodEffects') return toJsonSchema(definition.schema);

  if (type === 'ZodString') {
    const result = { type: 'string' };
    if (definition.checks?.some((check) => check.kind === 'url')) result.format = 'uri';
    return result;
  }
  if (type === 'ZodNumber') {
    return {
      type: 'number',
      ...(definition.checks?.find((check) => check.kind === 'min') ? { minimum: definition.checks.find((check) => check.kind === 'min').value } : {}),
      ...(definition.checks?.find((check) => check.kind === 'max') ? { maximum: definition.checks.find((check) => check.kind === 'max').value } : {}),
    };
  }
  if (type === 'ZodBoolean') return { type: 'boolean' };
  if (type === 'ZodEnum') return { type: 'string', enum: definition.values };
  if (type === 'ZodArray') return { type: 'array', items: toJsonSchema(definition.type) };
  if (type === 'ZodObject') {
    const properties = {};
    const required = [];
    for (const [key, value] of Object.entries(definition.shape())) {
      properties[key] = toJsonSchema(value);
      if (!isOptionalNode(value)) required.push(key);
    }
    return { type: 'object', properties, required, additionalProperties: false };
  }
  if (type === 'ZodUnion') return toJsonSchema(definition.options[0]);
  return { type: 'string' };
}
