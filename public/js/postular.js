const applicationForm = document.querySelector("#application-form");

if (applicationForm) {
  for (const [emailId, confirmationId] of [
    ["email", "re-email"],
    ["email_profesor", "re-email_profesor"]
  ]) {
    const email = document.getElementById(emailId);
    const confirmation = document.getElementById(confirmationId);
    confirmation.addEventListener("paste", (event) => event.preventDefault());

    const validateEmails = () => {
    confirmation.setCustomValidity(
      confirmation.value && confirmation.value !== email.value
        ? "Los correos deben coincidir."
        : ""
    );
    };
    confirmation.addEventListener("input", validateEmails);
    email.addEventListener("input", validateEmails);
  }
}

function enableSchoolSearch(inputId, hiddenId, minLength) {
  const input = document.getElementById(inputId);
  const selectedSchool = document.getElementById(hiddenId);
  if (!input || !selectedSchool || !window.jQuery?.fn?.autocomplete) return;

  const status = document.createElement("span");
  status.className = "form-text text-muted";
  status.setAttribute("aria-live", "polite");
  input.insertAdjacentElement("afterend", status);

  window.jQuery(input).autocomplete({
    minLength,
    delay: 200,
    source(request, respond) {
    fetch(`/api/colegios?q=${encodeURIComponent(request.term)}`)
      .then((result) => {
        if (!result.ok) throw new Error("No fue posible buscar establecimientos.");
        return result.json();
      })
      .then((schools) => {
        status.textContent = schools.length ? "" : "No hay resultados";
        respond(schools);
      })
      .catch(() => {
        status.textContent = "No fue posible buscar establecimientos. Inténtalo nuevamente.";
        respond([]);
      });
    },
    select(_event, choice) {
    input.value = choice.item.label;
    selectedSchool.value = choice.item.id;
    status.textContent = "";
    return false;
    },
    change(_event, choice) {
    if (!choice.item) selectedSchool.value = "";
    }
  });

  input.addEventListener("input", () => {
    selectedSchool.value = "";
  });
}

enableSchoolSearch("establecimiento_", "establecimiento", 3);
enableSchoolSearch("recomendacion-establecimiento", "recomendacion-establecimiento-id", 1);
