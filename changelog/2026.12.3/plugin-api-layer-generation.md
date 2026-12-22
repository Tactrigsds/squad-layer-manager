---
audience: operators
kind: added
---

Plugins can replace SLM's layer generator.

`slm/systems/layer-generation` registers a plugin's generator for a server, runs SLM's own generator on any input so
a plugin can build on it, and reports which generator runs now. A generated queue item's `source` names the plugin
that generated it in `pluginId`. The server setting `queue.mainPool.generator` chooses the generator, and defaults to
`{ type: 'auto' }`.
