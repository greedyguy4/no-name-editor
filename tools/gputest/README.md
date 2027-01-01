# Enhancer check

Runs the real enhancer on generated test pictures inside the web view each platform uses, and compares the results with
`reference.json`. The **Enhancer check** workflow (`.github/workflows/gpu-test.yml`) does this on every push that touches
the renderer:

| platform | web view                                  | graphics path             |
|----------|-------------------------------------------|---------------------------|
| Windows  | Edge (the engine of WebView2)             | Direct3D 11, software     |
| Linux    | WebKitGTK                                 | Mesa, software            |
| Android  | System WebView in an x86_64 emulator      | OpenGL ES, SwiftShader    |

These are software renderers: they prove the shaders compile, run and give the same picture, not how fast a real GPU is.

By hand:

    node tools/gputest/serve.mjs            # then open http://localhost:8765/ in the web view to test
    node tools/gputest/validate.mjs         # GLSL ES 3.00 check of every shader (needs glslangValidator)
    node tools/gputest/serve.mjs --save-reference   # after an intended change to the picture
