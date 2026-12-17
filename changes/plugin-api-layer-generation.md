---
audience: operators
kind: added
---

The plugin API is version 4.1, and plugins can replace SLM's layer generator. A plugin built for 4.0 still loads.

`slm/systems/layer-generation` registers a plugin's generator for a server, runs SLM's own generator on any input so
a plugin can build on it, and reports which generator runs now. A generated queue item's `source` names the plugin
that generated it in `pluginId`. The server setting `queue.mainPool.generator` chooses the generator, and defaults to
`{ type: 'auto' }`.
