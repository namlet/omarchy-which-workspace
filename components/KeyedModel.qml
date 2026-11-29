import QtQuick
import "../Model.js" as Model

// A list model of string keys that changes only where `keys` change (see
// Model.keyedChanges). A Repeater over it keeps the delegate of every key that stays,
// so a thumbnail, which is a capture, survives Hyprland's updates: each update is a
// fresh list, and a Repeater handed that list would rebuild every delegate.
ListModel {
  id: keyed
  property var keys: []

  onKeysChanged: {
    const current = []
    for (let i = 0; i < keyed.count; i++) current.push(keyed.get(i).key)
    Model.keyedChanges(current, keyed.keys).forEach(function(step) {
      if (step.op === "remove") keyed.remove(step.at)
      else if (step.op === "move") keyed.move(step.from, step.to, 1)
      else keyed.insert(step.at, { key: step.key })
    })
  }
}
