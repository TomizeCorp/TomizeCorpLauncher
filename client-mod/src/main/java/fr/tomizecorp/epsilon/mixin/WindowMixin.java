package fr.tomizecorp.epsilon.mixin;

import fr.tomizecorp.epsilon.EpsilonBranding;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import net.minecraft.client.util.Icons;
import net.minecraft.client.util.Window;
import net.minecraft.resource.InputSupplier;
import net.minecraft.resource.ResourcePack;
import net.minecraft.util.Util;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Window.class)
public abstract class WindowMixin {
    @Inject(method = "setTitle", at = @At("HEAD"), cancellable = true)
    private void epsilon$setTitle(String ignored, CallbackInfo ci) {
        EpsilonBranding.setTitle(((Window)(Object)this).getHandle());
        ci.cancel();
    }

    @Redirect(
        method = "setIcon",
        at = @At(
            value = "INVOKE",
            target = "Lnet/minecraft/client/util/Icons;getIcons(Lnet/minecraft/resource/ResourcePack;)Ljava/util/List;"
        )
    )
    private List<InputSupplier<InputStream>> epsilon$windowsIcon(Icons icons, ResourcePack pack) throws IOException {
        if (Util.getOperatingSystem() == Util.OperatingSystem.WINDOWS) {
            var logo = EpsilonBranding.class.getResource("/assets/epsilon/icon.png");
            if (logo != null) {
                return List.of(logo::openStream);
            }
        }
        return icons.getIcons(pack);
    }
}
