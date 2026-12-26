# Transform libraries

Transform scripts run inside a Node.js VM context with these libraries available:

- **Lodash** as `lodash` or `_` for collection, object, string, and utility functions.
- **Day.js** as `dayjs` for date parsing, formatting, and manipulation.

Example:

```js
const occurredOn = dayjs(payload.created_at).format('YYYY-MM-DD');
return {
  payload: {
    order_key: lodash.snakeCase(payload.order_name),
    occurred_on: occurredOn,
  },
};
```

Library sources are loaded lazily on first use and evaluated from their installed distribution inside the VM for each transform context that references them (comments and quoted strings are ignored during detection). The transform does not receive host-side library objects. Evaluating Lodash in a fresh VM context adds per-delivery CPU overhead. The VM has a 50 ms execution timeout, but Node.js documents that `vm` is not a security boundary; use transform scripts only from trusted administrators.
