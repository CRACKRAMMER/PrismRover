package test.rover.push;

import android.inputmethodservice.InputMethodService;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.widget.Button;

/** Fixed text input for the disposable emulator. No reader, storage or network. */
public final class FixtureIme extends InputMethodService {
    @Override public View onCreateInputView() {
        Button button = new Button(this);
        button.setText("Test Chinese composition (F8)");
        button.setOnClickListener(v -> compose());
        return button;
    }

    @Override public boolean onKeyDown(int code, KeyEvent event) {
        if (code != KeyEvent.KEYCODE_F8) return super.onKeyDown(code, event);
        if (event.getRepeatCount() == 0) compose();
        return true;
    }

    private void compose() {
        EditorInfo info = getCurrentInputEditorInfo();
        if (info == null || !"com.crackrammer.prismrover".equals(info.packageName)
                || (info.inputType & InputType.TYPE_MASK_CLASS) != InputType.TYPE_CLASS_TEXT) return;
        int variation = info.inputType & InputType.TYPE_MASK_VARIATION;
        if (variation == InputType.TYPE_TEXT_VARIATION_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                || variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) return;
        InputConnection input = getCurrentInputConnection();
        if (input == null) return;
        input.setComposingText("shen", 1);
        input.setComposingText("shencha", 1);
        input.commitText("审查", 1);
        input.setComposingText("wenjian", 1);
        input.setComposingText("文件", 1);
        input.finishComposingText();
    }
}

