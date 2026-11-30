"""Turns a "Back up all training" file into default-models.js.   python tools/make_default_models.py backup.json [--demo]
--demo marks models trained on the simulated demo signal, so the website says so.
Copies only the three trained models. Recordings, settings, eye calibration and names are left out."""
import json, sys
from pathlib import Path

backup = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
if backup.get('_type') != 'emg-posture-backup':
    sys.exit('This is not a "Back up all training" file.')
out = {}
for name, key in [('posture', 'emgPosture.model'), ('tap', 'emgPosture.tapModel'), ('flex', 'emgPosture.flexModel')]:
    model = json.loads(backup.get(key) or 'null')
    if model:
        model.pop('builtin', None)
        model.pop('key', None)
        model.pop('demo', None)
        if '--demo' in sys.argv:
            model['demo'] = True
        out[name] = model
        print(f"{name:8} trained {model.get('trained', 'date unknown')}")
    else:
        print(f'{name:8} not in this backup')
if not out:
    sys.exit('No trained models in this backup. Train first, then back up again.')
target = Path(__file__).resolve().parent.parent / 'default-models.js'
target.write_text('// Built-in models (made by tools/make_default_models.py). Trained models only, no recordings.\n'
                  'window.EMG_DEFAULT_MODELS=' + json.dumps(out, separators=(',', ':')) + ';\n', encoding='utf-8', newline='\n')
print('wrote', target)
